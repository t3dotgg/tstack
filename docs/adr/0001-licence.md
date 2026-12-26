---
patstack: decision-record/0.1
id: ADR-0001
kind: choice
status: approved
origin: authored
title: Licence
topic: patstack.licence
statement: >-
  Pat Stack is distributed under the MIT licence with a dual copyright notice:
  Patrick Chouinard for Pat Stack, and Theo Browne for the material under
  reference/tstack/, which is derived from t3dotgg/tstack.
question: Under which licence and notices is Pat Stack distributed?
options:
  - id: mit-dual-copyright
    label: MIT with a dual copyright notice
    summary: >-
      One permissive licence for the whole repository; the root LICENSE names
      Patrick Chouinard and, for reference/tstack/, Theo Browne.
  - id: apache-new-mit-prior-art
    label: Apache-2.0 for new work, MIT kept for the prior art
    summary: >-
      Adds an explicit patent grant and a NOTICE convention for new work, at
      the cost of two licences in one repository.
  - id: mpl-2
    label: MPL-2.0
    summary: >-
      File-level copyleft: modified Pat Stack files stay open, while larger
      works that include them may use any licence.
recommended: mit-dual-copyright
rationale: >-
  The maintainer decided this option. It is permissive, identical to the
  upstream licence of the forked material, and needs no compatibility
  analysis between two licences inside one repository.
selected: mit-dual-copyright
value: mit-dual-copyright
approved_by: Patrick Chouinard
approved_on: "2026-12-03"
---

# ADR-0001: Licence

## Status

Approved on 2026-12-03 by Patrick Chouinard. Recorded by an agent with `origin: authored` from the decision the maintainer stated; ratified when the maintainer merges the pull request that introduces this record ([process](README.md#process)). Not superseded.

## Context

- This repository was forked from [t3dotgg/tstack](https://github.com/t3dotgg/tstack), distributed under the MIT licence with the notice "Copyright (c) 2026 Theo Browne". The MIT licence requires that the copyright notice and permission notice be kept in all copies or substantial portions of the software.
- The forked skills now live, unmodified, under `reference/tstack/` ([ADR-0002](0002-quarantine-tstack-prior-art.md)), with the upstream licence reproduced in `reference/tstack/LICENSE`.
- The root [`LICENSE`](../../LICENSE) carries the MIT permission notice with two copyright lines: Patrick Chouinard, and Theo Browne for the material under `reference/tstack/`, derived from t3dotgg/tstack.
- Pat Stack's product is a specification framework meant to be adopted by teams and organizations that write their own skills ([`docs/INTENT.md`](../INTENT.md) s.15). Adoption by organizations favours a permissive licence with a well-known text.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.17 recommends "MIT, subject to your approval" as the project licence, as a recommendation, explicitly not a decision. No earlier ADR exists. In the working session of 2026-12-03 that commissioned the foundation phase, the maintainer stated the decision: the licence is MIT, with a dual copyright notice naming Patrick Chouinard and, for `reference/tstack/`, Theo Browne. This record cites that statement; it does not infer the decision from INTENT.

## Question

Under which licence and notices is Pat Stack distributed?

## Options

### Option A: MIT with a dual copyright notice (`mit-dual-copyright`)

One MIT licence covers the whole repository. The root `LICENSE` names Patrick Chouinard as copyright holder of Pat Stack and keeps Theo Browne's notice for the material under `reference/tstack/`.

- Consequences: one licence text for adopters to review; the upstream notice is preserved exactly as the MIT licence requires; no file-by-file licence headers are needed.
- Risks: MIT has no explicit patent grant. Contributors are not asked for any sign-off, so provenance of contributions rests on the pull request history alone.

### Option B: Apache-2.0 for new work, MIT kept for the prior art (`apache-new-mit-prior-art`)

New Pat Stack work is licensed under Apache-2.0; `reference/tstack/` stays under its MIT licence.

- Consequences: an explicit patent grant and patent-retaliation clause for new work; a `NOTICE` file convention; MIT material can be included in an Apache-2.0 project.
- Risks: two licences in one repository, so every file's licence depends on its location; Apache-2.0's change-notice obligations add friction for adopters who copy schemas or core text into their own repositories.

### Option C: MPL-2.0 (`mpl-2`)

New Pat Stack work is licensed under MPL-2.0, a file-level copyleft licence; the prior art stays MIT.

- Consequences: modifications to Pat Stack's own files remain open, while organizations may embed them in larger works under any licence.
- Risks: copyleft obligations attach to copied core documents and schemas, which organizations are expected to adapt and redistribute in their own profiles; some corporate policies restrict copyleft licences, which works against adoption.

## Other option

The maintainer may describe a different licence or notice arrangement (for example a separate licence for documentation). It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. The maintainer decided it; it matches the upstream licence of the forked material, keeps one permissive text for the whole repository, and needs no analysis of how two licences interact. The missing patent grant is an accepted trade-off for a specification framework with no committed executable code in this phase ([ADR-0003](0003-specification-only-foundation.md)).

## Decision

Option A (`mit-dual-copyright`), stated by Patrick Chouinard on 2026-12-03. The root `LICENSE` already carries the dual notice; this record documents it.

## Consequences

- `LICENSE` keeps the MIT text with both copyright lines; `reference/tstack/LICENSE` keeps the upstream licence unchanged.
- `README.md` (section "Licence") cites this ADR.
- No requirement area changes: licensing is not part of the core.
- A contribution policy (for example a developer certificate of origin) is not decided here; it would be a separate ADR.

## Dependent requirements

None. This ADR is approved, so no requirement carries a proposed marker naming it.
