---
patstack: contract/0.1
contract: review
status: proposed
---

# Code review contract for {{project-name}}

## Applicability

{{Describe the code this contract governs, for example all production code in this repository.}}

## Rules

- [REV-001] MUST: Authentication boundaries remain intact.
- [REV-002] MUST: Every public API change includes regression tests.

## Decisions

```patstack-decision
id: REV-003
kind: choice
topic: review.max-nits
status: proposed
origin: bootstrapped
statement: A review reports at most a fixed number of nits.
question: How many nits may a review report?
options:
  - id: three
    label: At most three nits
    summary: Keeps reviews focused on consequential findings.
    value: 3
  - id: unlimited
    label: No cap
    summary: Reports every nit found.
    value: null
recommended: three
rationale: A cap keeps reviewer attention on findings that change the merge decision.
```
