---
patstack: contract/0.1
contract: review
status: approved
approved_by: Jane Doe
approved_on: "2026-11-20"
---

# Code review contract

## Applicability

Applies to all production code in this repository.

## Rules

- [REV-001] MUST: Authentication boundaries remain intact.
- [REV-002] MUST: Every public API change includes regression tests
  that exercise the changed behaviour.
- [REV-003] SHOULD: A change that adds a dependency explains
why the existing ones are not enough.

## Decisions

No decisions are recorded yet.
