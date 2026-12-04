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

## Decisions

```patstack-decision
id: REV-002
kind: choice
topic: tech-stack.database
status: approved
origin: authored
statement: Services store relational data in PostgreSQL.
value: postgresql
approved_by: Jane Doe
approved_on: "2026-11-20"
```
