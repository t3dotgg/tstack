---
patstack: contract/0.1
contract: tech-stack
status: approved
approved_by: Jane Doe
approved_on: "2026-09-14"
---

# Personal technology preferences

## Applicability

Applies to new services and tools I create.

## Rules

- [TS-001] SHOULD: New services expose a health check endpoint.

## Decisions

```patstack-decision
id: TS-002
kind: choice
topic: tech-stack.database
status: approved
origin: asked
statement: New services store relational data in PostgreSQL.
question: Which database do new services use?
options:
  - id: postgresql
    label: PostgreSQL
    summary: Mature relational database with strong transactional guarantees; needs a server.
  - id: sqlite
    label: SQLite
    summary: Embedded and free of administration; limited concurrent writes.
recommended: postgresql
rationale: New services usually have several concurrent writers.
selected: postgresql
value: postgresql
assumptions:
  - Services have more than one concurrent writer.
approved_by: Jane Doe
approved_on: "2026-09-14"
```

```patstack-decision
id: TS-003
kind: command
topic: tech-stack.install-command
status: approved
origin: authored
statement: Dependencies are installed with a frozen lockfile.
value: ["pnpm", "install", "--frozen-lockfile"]
approved_by: Jane Doe
approved_on: "2026-09-14"
```
