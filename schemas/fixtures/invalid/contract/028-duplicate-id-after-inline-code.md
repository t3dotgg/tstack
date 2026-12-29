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
- [REV-002] MUST: Every public API change includes regression tests.

## Decisions

```pnpm test``` runs the checks that the record below relies on.

```patstack-decision
id: REV-001
kind: command
topic: review.verify-command
status: approved
origin: authored
statement: The canonical verification command is make verify.
value: ["make", "verify"]
approved_by: Jane Doe
approved_on: "2026-11-20"
```
