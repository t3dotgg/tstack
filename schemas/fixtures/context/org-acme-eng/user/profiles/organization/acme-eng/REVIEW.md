---
patstack: baseline/0.1
contract: review
profile: acme-eng
version: "2.3.0"
exception_approvers:
  - Alex Martin
---

# Acme engineering review baseline

## Applicability

Applies to every repository reviewed under the Acme engineering profile.

## Rules

- [SEC-001] MUST: Secrets, tokens and private keys are never committed to the repository.
- [SEC-002] MUST: Every change to an authentication boundary is reviewed by a second engineer.
- [SEC-003] SHOULD: A pull request links the issue it resolves.

## Decisions

```patstack-decision
id: SEC-004
kind: choice
topic: review.max-nits
force: must
status: approved
origin: authored
statement: A review reports at most three nits.
value: 3
approved_by: Alex Martin
approved_on: "2026-10-01"
```

```patstack-decision
id: SEC-005
kind: command
topic: review.verify-command
force: must
status: approved
origin: authored
statement: The canonical verification command is make verify.
value: ["make", "verify"]
approved_by: Alex Martin
approved_on: "2026-10-01"
```
