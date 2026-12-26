---
patstack: contract/0.1
contract: review
status: approved
approved_by: Jane Doe
approved_on: "2026-11-20"
baselines:
  - source: org/acme-eng
    version: "2.3.0"
---

# Code review contract

## Applicability

Applies to all production code in this repository.

## Rules

- [REV-001] MUST: Secrets, tokens and private keys are never committed to the repository.
- [REV-002] MUST: Every public API change includes regression tests.

## Decisions

No decisions are recorded yet.
