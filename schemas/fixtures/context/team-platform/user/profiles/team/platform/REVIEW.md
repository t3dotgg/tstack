---
patstack: baseline/0.1
contract: review
profile: platform
version: "1.5.0"
---

# Platform team review baseline

## Applicability

Applies to repositories the platform team maintains.

## Rules

- [PLT-003] SHOULD: A pull request links the issue it resolves.

## Decisions

```patstack-decision
id: PLT-001
kind: choice
topic: review.max-nits
force: should
status: approved
origin: authored
statement: A review reports at most three nits.
value: 3
approved_by: Alex Martin
approved_on: "2026-10-01"
```
