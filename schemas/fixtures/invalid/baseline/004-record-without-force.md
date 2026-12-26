---
patstack: baseline/0.1
contract: review
profile: acme-eng
version: "2.3.0"
---

# Acme engineering review baseline

## Applicability

Applies to every repository reviewed under the Acme engineering profile.

## Rules

- [SEC-001] MUST: Secrets, tokens and private keys are never committed to the repository.

## Decisions

```patstack-decision
id: SEC-002
kind: choice
topic: review.max-nits
status: approved
origin: authored
statement: A review reports at most three nits.
value: 3
approved_by: Alex Martin
approved_on: "2026-10-01"
```
