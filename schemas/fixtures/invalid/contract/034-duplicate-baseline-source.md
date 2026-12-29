---
patstack: contract/0.1
contract: review
status: approved
approved_by: Jane Doe
approved_on: "2026-11-20"
baselines:
  - source: org/acme-eng
    version: "2.3.0"
  - source: org/acme-eng
    version: "2.4.0"
---

# Code review contract

## Applicability

Applies to all production code in this repository.

## Rules

- [REV-001] MUST: Every public API change includes regression tests.

## Decisions

```patstack-decision
id: REV-002
kind: choice
topic: review.max-nits
status: approved
origin: authored
statement: A review reports at most three nits.
value: 3
approved_by: Jane Doe
approved_on: "2026-11-20"
```

```patstack-decision
id: REV-003
kind: choice
topic: review.max-nits
status: proposed
origin: drafted
statement: A review reports at most five nits.
value: 5
supersedes:
  - REV-002
```
