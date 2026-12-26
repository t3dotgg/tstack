# **Pat Stack — Foundational architecture and implementation blueprint**

**Version 0.1 — December 3, 2026**

Pat Stack is not simply a collection of AI skills. It is an opinionated framework for designing, distributing, executing and evolving agentic engineering skills through standardized contracts, persistent knowledge, human collaboration and deterministic tooling.

Its primary product is not the engineering standards themselves, but the **meta-harness that makes engineering standards operational**.

The framework must remain valuable even if every engineering standard it initially ships with is eventually replaced.

## **1. Foundational philosophy**

Our discussion produced five principles that should become part of Pat Stack's identity and foundational specification.

**Policy lives with the work, procedure lives with the worker.**

Separate project-specific information from reusable execution capabilities.

**Deterministic execution, semantic orchestration.**

Use intelligence to select and coordinate behaviour. Use deterministic mechanisms to execute it whenever possible.

**Governance becomes a by-product of doing work rather than a prerequisite for doing work.**

Allow projects to progressively acquire and improve their governance through normal skill usage.

**Never ask a question whose answer you already have, and never waste an opportunity to learn from an answer you receive.**

Make human decisions reusable, explicit and persistent.

**The standards should be replaceable. The methodology should survive their replacement.**

Keep the framework independent of particular languages, technologies, organizations and agent providers.

Your own observation also belongs prominently in the project manifesto:

> If you don't want your documentation to become stale, make sure that your execution layer is your documentation.

The implementation should make documentation an operational input rather than simply a historical record.

## **2. The collaboration model**

Pat Stack recognizes three complementary participants.

**Human**

Establishes objectives, makes authoritative decisions, approves exceptions and accepts accountability.

**AI agent**

Interprets requirements, discovers knowledge, proposes alternatives, resolves ambiguity and orchestrates execution.

**Deterministic software**

Executes well-defined operations, validates schemas, runs tests and enforces mechanical constraints.

Collaboration does not mean making the participants interchangeable. It means making their strengths complementary.

Pat Stack should never use an LLM to perform an operation that a conventional program can perform more reliably without sacrificing necessary flexibility.

## **3. Architectural separation of responsibilities**

The architecture separates four categories of information and behaviour.

| Layer                   | Responsibility                                              | Ownership            |
| ----------------------- | ----------------------------------------------------------- | -------------------- |
| Meta-contract           | How every skill must behave                                 | Pat Stack maintainer |
| Shared skill            | How a specialized activity is performed                     | Tooling team         |
| Baseline standard       | Organizational engineering requirements and recommendations | Standards owners     |
| Local Markdown contract | Project-specific decisions and configuration                | Project team         |
| Current task            | Temporary requirements and execution context                | User                 |

This separation allows a central tooling team to maintain one version of each skill while thousands of repositories independently maintain their own configurations.

Skills should be distributed at user, organization or plugin level. Individual projects should not need to maintain duplicate copies of shared skills.

## **4. The Pat Stack Skill Contract**

This is the most important architectural artifact of the entire project.

Before implementing its specialized behaviour, every Pat Stack skill must conform to a common lifecycle and interaction contract.

### **4.1 Universal lifecycle**

1. **Discover**

   Locate the applicable baseline standards, user preferences, repository documents and existing decisions.
2. **Bootstrap**

   Initialize missing repository contracts using available standards and discovered project information.
3. **Resolve**

   Identify unresolved decisions, conflicting instructions and missing information. Ask only necessary questions.
4. **Persist**

   Offer to record durable decisions in the appropriate information layer, subject to approval.
5. **Execute**

   Perform the skill's specialized function using the resolved configuration and deterministic tooling where available.
6. **Validate**

   Verify results, detect governance drift and identify knowledge that should be corrected or improved.

Specialized skills implement different execution behaviours, but they all inherit this common lifecycle.

The lifecycle should not be independently reinvented inside every skill. Pat Stack should provide shared instructions and, wherever practical, reusable executable components to implement it.

### **4.2 Three mandatory operating modes**

RawPolicyExecute

## **Raw bootstrap**

No organizational baseline and no repository contract.

1. Inspect available project information.
2. Apply general engineering recommendations.
3. Identify missing decisions.
4. Propose an initial repository contract.
5. Obtain approval and proceed.

These modes allow Pat Stack to operate in greenfield projects, existing repositories, individual development environments and enterprises with vastly different governance maturity.

The absence of documentation should trigger initialization, not cause the skill to blindly execute without context.

## **5. The skill/document counterpart pattern**

Every applicable engineering capability should have a standardized information contract and a reusable execution skill that consumes it.

The filenames below are proposed initial conventions, not an exhaustive or finalized catalogue.

| Information contract | Execution skill   | Responsibility                                  |
| -------------------- | ----------------- | ----------------------------------------------- |
| `REVIEW.md`          | `code-review`     | Quality criteria and review execution           |
| `ARCHITECTURE.md`    | `architecture`    | Architectural analysis and decisions            |
| `SETUP.md`           | `setup`           | Development environment preparation             |
| `INSTALL.md`         | `install`         | Application installation                        |
| `DEPLOY.md`          | `deploy`          | Deployment and rollback                         |
| `TESTING.md`         | `testing`         | Testing strategy and execution                  |
| `SECURITY.md`        | `security-review` | Security requirements and assessment            |
| `DEVELOPMENT.md`     | `development`     | Development conventions and workflows           |
| `GRILLING.md`        | `grill-with-me`   | Persistent decisions and contextual questioning |
| `TECH-STACK.md`      | `tech-stack`      | Technology selection and validation             |

The document is the project-specific configuration. The skill is the reusable procedure.

Not every descriptive document necessarily needs an execution counterpart. The pattern is particularly valuable where documentation represents information that an agent needs to perform a recurring engineering activity.

### **Example: code review**

**REVIEW\.md**

Information contract

- Security requirements
- Architecture boundaries
- Quality thresholds
- Required tests
- Accepted exceptions
- Blocking conditions

**Code review skill**

Execution procedure

- Load review policy
- Analyze code changes
- Trace affected dependencies
- Execute verification tools
- Classify findings
- Report evidence

The code review skill should not hardcode which database, authentication system, programming language or testing framework a project uses.

Those decisions should come from the project's applicable information contracts and organizational baseline.

## **6. Standards and knowledge hierarchy**

Pat Stack must support organizational standards without requiring an organization to already have mature governance.

The following resolution hierarchy is my proposed formalization of our discussion. The exact precedence and exception mechanism still need to be ratified during implementation.

**1. Mandatory organizational requirements**

Non-overridable without authorized exceptions.

**2. Approved repository decisions**

Project-specific requirements and approved exceptions.

**3. Persistent user or team preferences**

Reusable choices applicable across projects.

**4. Baseline recommendations**

Default engineering practices where no decision exists.

**5. Discovered project practices**

Evidence of current implementation, not automatic policy.

The critical rules are:

- Observed behaviour is not automatically approved behaviour.
- Recommendations are not mandatory requirements.
- Project-specific exceptions must be explicit.
- Temporary task decisions must not silently become persistent standards.
- An unresolved conflict between authoritative instructions must be surfaced rather than silently interpreted away.

This prevents a bootstrap operation from accidentally transforming existing technical debt into official engineering policy.

### **Standards distributed with skills**

A shared skill may contain reference documents describing corporate or personal standards.

For example, a code review skill could ship with a baseline review standard, while an architecture skill ships with an architecture standard.

Organizations should be able to replace these reference standards without rewriting the underlying execution methodology.

Each skill should compare the local contract with the applicable baseline during execution. When a standard changes, the skill should identify discrepancies and propose updates, not silently rewrite approved project decisions.

## **7. Universal human interaction protocol**

Every skill must inherit a consistent method for asking questions and capturing decisions.

### **Before asking a question**

The skill must search for an existing answer in all applicable information sources. It must also determine whether that answer is still relevant, valid and appropriate for the current task.

Only unresolved or contradictory decisions should reach the user.

### **When asking a question**

Every genuine decision question should include at least two meaningful alternatives, identify the recommended option, and provide a concise explanation of its recommendation.

It should allow the user to introduce another option.

For example:

Illustrative Pat Stack interaction

**Which database should this project use?**

No existing database decision was found in the applicable contracts.

**A. PostgreSQL**

Recommended

Supports the required transactional model, concurrency and anticipated growth.

**B. SQLite**

Simpler deployment, but less suitable for the expected concurrent write workload.

**Decision persistence**

Use this choice for the current task only, establish it as a project decision in TECH-STACK.md, or propose it as a reusable personal or organizational preference.

If PostgreSQL was already selected in an applicable technology contract, this interaction should never occur unless new requirements genuinely challenge that decision.

### **After receiving an answer**

The skill must distinguish between immediate execution and persistent knowledge.

It should explicitly offer to record appropriate decisions in the associated Markdown document or other authorized information layer.

The skill must not silently promote decisions to broader scopes. A repository-specific choice is not automatically a personal standard, and a personal preference is not automatically an enterprise policy.

The result is an explicit learning mechanism that works independently of any particular LLM's memory implementation.

## **8. Deterministic execution requirements**

Pat Stack should establish an implementation preference order for every skill.

**1. Executable code**

Scripts, functions, CLI tools and APIs

Preferred

**2. Machine-readable contracts**

Schemas, structured configuration and state machines

**3. Explicit semantic instructions**

Constrained procedures and decision rules

**4. Open semantic reasoning**

Ambiguity, exploration and judgment

When needed

The objective is not to eliminate semantic interpretation. It is to isolate it where it provides genuine value.

| Operation                                             | Preferred mechanism                   |
| ----------------------------------------------------- | ------------------------------------- |
| Determine whether `REVIEW.md` exists                  | Filesystem operation                  |
| Validate a contract's version                         | Schema validation                     |
| Interpret an architectural requirement                | LLM reasoning                         |
| Identify possible engineering alternatives            | LLM reasoning                         |
| Approve a permanent decision                          | Human                                 |
| Run regression tests                                  | Script                                |
| Determine whether tests passed                        | Exit code and structured results      |
| Interpret the significance of a failure               | LLM reasoning                         |
| Update an approved configuration field                | Deterministic editing where practical |
| Verify that a skill implements the required structure | Automated conformance checks          |

Structured Markdown alone is not sufficient to guarantee deterministic behaviour. Wherever a requirement can be mechanically validated, the framework should provide an actual validation mechanism.

## **9. Proposed Pat Stack repository structure**

This is the implementation layout I would recommend. We agreed on the architecture and separation of responsibilities, but had not yet formally established the physical repository structure.

**pat-stack/**

├── README.md\
├── MANIFESTO.md\
├── CHANGELOG.md\
├── LICENSE\
│\
├── core/\
│   ├── SKILL-CONTRACT.md\
│   ├── INTERACTION-PROTOCOL.md\
│   ├── KNOWLEDGE-RESOLUTION.md\
│   ├── EXECUTION-PRINCIPLES.md\
│   ├── BOOTSTRAP-PROTOCOL.md\
│   └── GOVERNANCE-DRIFT.md\
│\
├── schemas/\
│   ├── skill.schema.json\
│   ├── contract.schema.json\
│   └── decision.schema.json\
│\
├── skills/\
│   ├── code-review/\
│   │   ├── SKILL.md\
│   │   ├── manifest.yaml\
│   │   ├── references/\
│   │   │   └── REVIEW-STANDARD.md\
│   │   ├── templates/\
│   │   │   └── REVIEW\.md\
│   │   ├── scripts/\
│   │   └── tests/\
│   │\
│   ├── architecture/\
│   ├── grill-with-me/\
│   ├── setup/\
│   └── testing/\
│\
├── standards/\
│   └── default/\
│\
├── tools/\
│   ├── validate-skill\
│   ├── validate-contract\
│   ├── resolve-context\
│   ├── detect-drift\
│   └── install\
│\
├── adapters/\
│   ├── claude-code/\
│   ├── codex/\
│   └── other-agents/\
│\
├── examples/\
│   ├── greenfield/\
│   ├── brownfield/\
│   └── enterprise/\
│\
├── tests/\
│   ├── conformance/\
│   ├── integration/\
│   └── evaluations/\
│\
└── docs/\
&#x20;   ├── skill-authoring.md\
&#x20;   ├── contract-authoring.md\
&#x20;   └── enterprise-adoption.md

### **Key architectural decisions**

The `core/` directory defines the universal behaviour. It is the constitution of Pat Stack.

The `skills/` directory contains specialized execution capabilities. Each skill declares which information contracts it consumes, which standard it uses, and how its behaviour is implemented.

The `standards/` directory provides an independently replaceable knowledge layer. Standards may also be bundled as references within distributed skills.

The `tools/` directory contains deterministic implementations of shared operations.

The `adapters/` directory handles differences between agent ecosystems. Agent-specific packaging should remain outside the conceptual core.

One important implementation constraint: a skill cannot be assumed to inherit instructions simply because a shared Markdown file exists somewhere in the repository. The installation or packaging mechanism must ensure that every distributed skill actually receives and applies the appropriate version of the core contract.

## **10. Proposed universal skill manifest**

I would introduce a machine-readable manifest in addition to `SKILL.md`.

This is an implementation recommendation rather than a previously finalized specification. Its purpose is to make skill conformance mechanically verifiable.

For example:

```
schema_version: "1.0"

skill:
  id: code-review
  version: "0.1.0"
  description: Evidence-based code review

patstack:
  contract_version: "1.0"
  lifecycle:
    - discover
    - bootstrap
    - resolve
    - persist
    - execute
    - validate

information_contracts:
  - path: REVIEW.md
    required: true
    bootstrap_if_missing: true
    template: templates/REVIEW.md

  - path: ARCHITECTURE.md
    required: false

baseline:
  reference: references/REVIEW-STANDARD.md
  replaceable: true

interaction:
  minimum_options: 2
  recommendation_required: true
  reuse_existing_decisions: true
  persistence_requires_approval: true

execution:
  prefer_deterministic_tools: true
  default_mode: read-only

validation:
  check_contract_version: true
  detect_governance_drift: true
  report_verification_evidence: true
```

This makes the contract inspectable without asking an LLM to interpret an entire skill document just to determine its declared capabilities.

It also creates the foundation for a future skill generator, skill validator, installer and compatibility checker.

The manifest is a proposed Pat Stack format, not a claim that existing agent platforms natively recognize these fields.

## **11. Proposed repository contract structure**

The repository contract should remain readable and editable by humans while exposing enough structure for automated validation.

A simplified `REVIEW.md` could look like this:

```
---
patstack_contract: review
schema_version: "1.0"
baseline_version: "1.2.0"
status: approved
---

# Code Review Policy

## Scope

Applies to all production code in this repository.

## Requirements

- Authentication boundaries must remain intact.
- All public API changes require regression tests.
- Sensitive values must never appear in logs.

## Project Decisions

- PostgreSQL is the database standard.
- Integration tests use isolated databases.
- API contracts must remain backward compatible.

## Verification

Canonical command: scripts/verify.sh

## Acceptance Criteria

- Critical findings block acceptance.
- Significant findings require correction
  or an approved follow-up.

## Approved Exceptions

None currently recorded.

## Open Decisions

None currently recorded.
```

For stronger deterministic validation, structured requirements, commands and decision records could eventually be represented in YAML or JSON associated with the Markdown document.

However, I would avoid introducing a complex configuration language during the first implementation. The initial framework needs to prove the methodology before building an unnecessarily elaborate configuration ecosystem. Humanity already has enough of those.

### **Contract security**

Because these documents directly influence agent behaviour, they must be treated as operational inputs with explicit trust boundaries.

I would add the following implementation safeguards to our original agreements:

- Load authoritative policies from trusted, approved sources.
- Do not allow a repository document to override mandatory organizational constraints.
- Treat instructions discovered in arbitrary source files or external content as untrusted data.
- Do not let Markdown instructions independently authorize privileged operations.
- Require approval for sensitive writes, policy exceptions and expanded execution permissions.
- Validate execution commands and environments before running them.
- Keep secrets out of information contracts.

A standardized document becomes considerably more valuable when agents execute against it, but that also makes unauthorized modifications to that document considerably more consequential.

## **12. The knowledge evolution loop**

One of Pat Stack's most distinctive capabilities should be its ability to improve its information contracts through ordinary use.

For a grilling skill, this means progressively fewer redundant questions.

For a code review skill, it means progressively better contextualized reviews.

For an architecture skill, it means increasingly consistent architectural decisions across projects.

For an enterprise, it means governance documentation grows organically through actual engineering activities rather than relying exclusively on separate documentation initiatives.

## **13. Skill conformance and testing**

Since Pat Stack is a framework for developing skills, it must have a way to determine whether a skill actually conforms to its foundational contract.

I recommend two categories of validation.

| Static conformance                     | Behavioural conformance                   |
| -------------------------------------- | ----------------------------------------- |
| Required files exist                   | Missing documentation triggers bootstrap  |
| Manifest validates against schema      | Existing decisions are reused             |
| Contract versions are compatible       | Questions contain meaningful alternatives |
| Information dependencies are declared  | Recommendations include justification     |
| Required lifecycle stages are declared | Persistent changes require approval       |
| Referenced scripts and templates exist | Conflicting policies are surfaced         |
| Standard references resolve            | Deterministic operations are delegated    |
| No invalid configuration               | Execution respects authority boundaries   |

Static validation should be conventional software.

Behavioural validation should use controlled scenarios, mocked environments, expected outcomes and repeated agent evaluations where appropriate.

An LLM declaring that a skill follows the contract is not sufficient evidence that it actually does.

### **Minimum conformance scenarios**

The first implementation should demonstrate that the same skill can handle:

| Scenario                         | Expected behaviour                             |
| -------------------------------- | ---------------------------------------------- |
| Empty greenfield repository      | Initialize a proposed contract                 |
| Existing undocumented repository | Discover practices and propose a contract      |
| Enterprise baseline available    | Bootstrap against that baseline                |
| Existing approved contract       | Execute without unnecessary questioning        |
| Known user preference            | Reuse the decision when applicable             |
| Conflicting mandatory policy     | Surface the conflict and stop affected actions |
| Updated baseline                 | Detect drift and propose changes               |
| Temporary decision               | Execute without permanently recording it       |
| Approved durable decision        | Update the appropriate contract                |
| Verification failure             | Report evidence without claiming success       |

## **14. Implementation roadmap**

I would deliberately avoid starting with a large catalogue of skills.

The architectural framework is your differentiator. The skills are its consumers and its proof of correctness.

## **Implementation checklist**

Proposed initial development roadmap

## **0/31**

**Phase 1 — Foundation**

0/7

Create the independent Pat Stack repository

Write MANIFESTO.md

Define SKILL-CONTRACT.md

Define the universal interaction protocol

Define knowledge resolution and authority rules

Define bootstrap and execution lifecycle

Create initial machine-readable schemas

**Phase 2 — Shared runtime**

0/6

Implement contract discovery

Implement manifest and contract validation

Implement shared knowledge resolution

Implement version and drift detection

Establish safe execution boundaries

Implement initial skill packaging and installation

**Phase 3 — Reference skills**

0/6

Implement code-review and REVIEW\.md

Implement grill-with-me and GRILLING.md

Implement architecture and ARCHITECTURE.md

Exercise all three operating modes

Verify persistent decision handling

Validate skill conformance across distinct workflows

**Phase 4 — Real-world validation**

0/6

Test on an empty greenfield project

Test on an existing undocumented project

Test with a simulated enterprise baseline

Test on an existing AOE repository

Test with Claude Code and Codex

Measure redundant questions and governance drift detection

**Phase 5 — Distribution**

0/6

Publish skill-authoring documentation

Publish information contract specifications

Implement skill scaffolding

Introduce replaceable standards profiles

Add automated conformance CI

Prepare independent open-source distribution

&#x20;Copy implementation checklist

### **Why these first three skills?**

**Code review** proves that engineering policies can be separated from review methodology.

**Grilling** proves persistent knowledge, intelligent questioning and progressive decision reuse.

**Architecture** proves contextual reasoning, baseline standards, exception management and cross-document dependencies.

Together, they exercise almost every major capability in the meta-contract. If your framework works for all three, you have considerably stronger evidence that it is a genuine framework rather than an abstraction designed around one particular use case.

## **15. Pat Stack's identity and positioning**

Pat Stack should remain independent of AOE. AOE can become its first substantial consumer and practical testing ground, but nothing in the framework should require AOE infrastructure or conventions.

Similarly, Claude Code and Codex should be supported execution environments, not architectural dependencies.

Based on our earlier research, there are useful precedents in projects such as [AI Workflow](https://github.com/cunhaax/ai-workflow?utm_source=chatgpt.com), [Agent OS](https://github.com/buildermethods/agent-os?utm_source=chatgpt.com) and [GitHub Spec Kit](https://github.com/github/spec-kit?utm_source=chatgpt.com).

However, the distinctive proposition of Pat Stack is the combination of:

- A universal skill lifecycle.
- Separation of execution from information.
- Self-bootstrapping project contracts.
- Replaceable engineering standards.
- Explicit human decision protocols.
- Persistent knowledge evolution.
- Deterministic execution with semantic orchestration.
- Mechanically verifiable skill conformance.

We have not established that nobody else has implemented this combination. That should not be necessary for the project to have value.

I would describe the project publicly as:

**Pat Stack — A framework for agentic engineering skills**

Pat Stack is a methodology and tooling framework for building reusable, self-bootstrapping AI skills that separate execution from information.

It combines standardized skill lifecycles, version-controlled knowledge contracts, replaceable engineering standards, explicit human collaboration and deterministic tooling to make agentic engineering consistent, contextual and progressively self-improving.

Policy lives with the work. Procedure lives with the worker.

Intelligence where judgment is required. Determinism everywhere else.

## **16. Initial implementation prompt**

This is what I would give your first coding agent to initiate the repository. It deliberately prevents the agent from prematurely disappearing into the implementation of twenty different skills.

# Pat Stack — Foundation Implementation

## Objective

Create the foundational repository for Pat Stack, an independent, agent-agnostic framework for developing standardized agentic engineering skills.

Pat Stack's primary product is the meta-framework governing skills, not the individual engineering standards or specialized skills themselves.

## Foundational principles

- Policy lives with the work, procedure lives with the worker.
- Deterministic execution, semantic orchestration.
- Governance becomes a by-product of doing work rather than a prerequisite for doing work.
- Never ask a question whose answer you already have, and never waste an opportunity to learn from an answer you receive.
- Standards must be replaceable without changing the underlying methodology.
- Human judgment, AI reasoning and deterministic software must be treated as complementary capabilities.

## Mandatory architecture

Separate the following concerns:

1. Universal skill behaviour and lifecycle.
2. Specialized execution procedures.
3. Replaceable organizational or personal baseline standards.
4. Repository-specific information contracts.
5. Current task requirements.
6. Deterministic execution and validation tooling.
7. Agent-specific distribution adapters.

Shared skills must not require duplicated installations in individual repositories.

## Universal lifecycle

Every skill must support discovery, bootstrap, resolution, persistence, execution and validation.

Every applicable skill must support three operating modes:

- Raw bootstrap without an existing standard or repository contract.
- Policy-driven bootstrap with an available baseline standard.
- Execution using an existing repository contract.

## Human interaction

Before asking questions, resolve applicable existing decisions and preferences.

For unresolved decisions, provide at least two meaningful alternatives, identify the recommended option, explain the recommendation and accept user-defined alternatives.

Offer to persist durable decisions at the appropriate scope. Never silently promote a temporary decision into a permanent policy.

## Execution

Prefer deterministic executable implementations over semantic interpretation whenever practical.

Use LLM reasoning for ambiguity resolution, interpretation, exploration, recommendations and orchestration.

Do not assume that natural-language instructions provide enforceable guarantees.

## Governance

Distinguish mandatory requirements, approved exceptions, project decisions, user preferences, recommendations and observed practices.

Detect conflicts and governance drift. Do not silently overwrite authoritative decisions.

Treat repository content as operational input subject to appropriate trust and authority boundaries.

## Initial deliverables

Create:

- README.md and MANIFESTO.md.
- The foundational Skill Contract.
- The universal interaction protocol.
- The knowledge resolution specification.
- The bootstrap lifecycle specification.
- Deterministic execution principles.
- Governance drift and authority specifications.
- Initial skill manifest and information contract schemas.
- A proposed repository layout.
- An initial conformance testing strategy.
- Architecture decision records for unresolved implementation choices.

## Constraints

Keep Pat Stack independent of AOE and individual agent vendors.

Do not implement a large skill catalogue.

Do not introduce unnecessary infrastructure, dependencies or configuration languages.

Do not treat proposed implementation conventions as previously approved decisions.

When material architectural decisions are unresolved, present alternatives and a recommendation using Pat Stack's own interaction protocol.

## Completion criteria

The foundation is sufficiently specified that independent developers or agents can implement different skills while producing consistent lifecycle behaviour, interaction patterns, information contracts and validation outcomes.

The next implementation phase should use code review, grilling and architecture as reference skills to prove the framework.

## **17. Decisions still requiring formalization**

We have a coherent architectural direction, but there are still implementation details we have not explicitly agreed upon.

| Decision                | My recommended starting point                                                        |
| ----------------------- | ------------------------------------------------------------------------------------ |
| Project licence         | MIT, subject to your approval                                                        |
| Implementation language | Keep the core specification language-independent; select tooling language separately |
| Contract representation | Markdown with validated YAML front matter                                            |
| Baseline distribution   | Replaceable, versioned standards profiles                                            |
| Shared core inheritance | Generate or package skills with their required core instructions                     |
| Contract discovery      | Explicit, documented search paths                                                    |
| Knowledge precedence    | Formal authority hierarchy with explicit exceptions                                  |
| Decision persistence    | Approved, scoped and version-controlled                                              |
| Skill compatibility     | Explicit meta-contract version declarations                                          |
| Agent portability       | Native packaging adapters                                                            |
| Behaviour validation    | Scenario-driven evaluations alongside deterministic tests                            |
| Upgrades                | Detect drift and propose migrations rather than silently rewriting contracts         |

These are design recommendations, not decisions that I am claiming you have already made.

No repository has been created or modified as part of this summary, and none of the proposed schemas or lifecycle implementations have been tested.

## **Final assessment**

The most important thing to preserve as you begin implementation is the distinction between **Pat Stack as a framework and Pat Stack as a collection of skills**.

The meta-contract should come first. Individual skills should demonstrate its effectiveness. Standards should remain interchangeable. Knowledge should remain portable. Execution should become increasingly deterministic.

You should be able to give another developer the Pat Stack Skill Contract, let them create a skill you have never seen before, and have that skill behave consistently with every other skill in the ecosystem.

That, to me, is the real acceptance test of the architecture.

And there is a rather satisfying recursive opportunity here: the first tool you eventually build with Pat Stack could be a skill-authoring skill that creates and validates new Pat Stack-compliant skills using Pat Stack's own contracts.

At that point, the methodology begins maintaining and extending itself, under human authority.
