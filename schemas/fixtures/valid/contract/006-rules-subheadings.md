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

Rules are grouped by concern; the groups are informative.

### Security

- [REV-001] MUST: Authentication boundaries remain intact.
- [REV-002] MUST NOT: Secrets appear in logs or error messages.

### Testing

- [REV-003] MUST: Every public API change includes regression tests.
- [REV-004] MAY: Snapshot tests replace assertions for generated files.

## Decisions

No decisions are recorded yet.
