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

- [REV-001] MUST: Every public API change includes regression tests.

## Decisions

```patstack-decision
id: REV-002
kind: command
topic: review.lint-command
status: approved
origin: authored
statement: The canonical lint command is make lint.
value: ["make", "lint"]
approved_by: Jane Doe
approved_on: "2026-11-20"
```

## Exceptions

```patstack-decision
id: REV-003
kind: exception
status: approved
origin: authored
statement: Changes to the legacy authentication module are reviewed by one engineer until the module is retired.
waives: org/acme-eng:REVIEW.md#SEC-002
applies_to:
  - legacy/auth/**
expires: "2027-03-31"
rationale: The module has a single maintainer and is scheduled for removal in the first quarter of 2027.
approved_by: Alex Martin
approved_on: "2026-11-25"
```
