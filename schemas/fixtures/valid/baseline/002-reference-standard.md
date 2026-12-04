---
patstack: baseline/0.1
contract: review
profile: code-review
version: "1.0.0"
---

# Code review reference standard

## Applicability

Recommendations for a repository that has no review policy of its own.

## Rules

- [CR-001] SHOULD: Every public API change includes regression tests.
- [CR-002] SHOULD: A pull request changes fewer than 400 lines.

## Decisions

```patstack-decision
id: CR-003
kind: choice
topic: review.max-nits
force: should
status: approved
origin: authored
statement: A review reports at most three nits.
value: 3
approved_by: Code review skill maintainers
approved_on: "2026-11-01"
```
