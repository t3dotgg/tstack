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

- [REV-001] MUST: Authentication boundaries remain intact.
- [REV-002] MUST: Every public API change includes regression tests.
- [REV-003] SHOULD: A pull request changes fewer than 400 lines.

## Decisions

```patstack-decision
id: REV-004
kind: command
topic: review.verify-command
status: approved
origin: authored
statement: The canonical verification command is scripts/verify.sh.
value: ["scripts/verify.sh"]
approved_by: Jane Doe
approved_on: "2026-11-20"
```
