---
patstack: contract/0.1
contract: review
status: approved
approved_by: Jane Doe
approved_on: "2026-11-20"
baselines:
  - source: team/platform
    version: "1.5.0"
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
origin: bootstrapped
force: should
statement: A review reports at most three nits.
value: 3
derived_from:
  ref: team/platform:REVIEW.md#PLT-001
  version: "1.4.0"
approved_by: Jane Doe
approved_on: "2026-11-20"
```

```patstack-decision
id: REV-003
kind: choice
topic: review.summary-style
status: revoked
origin: bootstrapped
force: should
statement: A review ends with a one-paragraph summary.
value: paragraph
derived_from:
  ref: team/platform:REVIEW.md#PLT-002
  version: "1.4.0"
approved_by: Jane Doe
approved_on: "2026-11-20"
```
