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
- - [REV-002] MUST: Every public API change includes regression tests.
-
  [REV-003] SHOULD: Tests run in under a minute.
- Prefer small changes, as asked by
  [REV-002] and the team guide.

Write a decision like this one, which is only an example:

````markdown
```patstack-decision
id: REV-001
```
````

```patstack-decision``` is the info string of a decision block.

## Decisions

No decisions are recorded yet.
