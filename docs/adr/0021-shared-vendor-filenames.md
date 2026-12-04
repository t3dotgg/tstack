---
patstack: decision-record/0.1
id: ADR-0021
kind: choice
status: proposed
origin: drafted
title: Shared vendor filenames
topic: patstack.shared-vendor-filenames
statement: >-
  Pat Stack contracts keep their plain filenames, such as REVIEW.md and
  SECURITY.md, even where vendor tools read the same files with other
  semantics and trust models; their bodies stay readable as plain
  instructions, their front matter and decision blocks are inert text to
  vendor tools, and every known collision is documented.
question: >-
  Pat Stack contract filenames such as REVIEW.md and SECURITY.md are also read
  by vendor tools with other semantics and trust models, so should Pat Stack
  share those files or use separate ones?
options:
  - id: share-files
    label: Share the files and document the collisions
    summary: >-
      One policy file serves Pat Stack and every vendor reviewer that reads
      it; the differences in semantics and trust model are documented, not
      engineered away.
  - id: namespaced-files
    label: Namespaced files such as .patstack/review.md
    summary: >-
      No vendor ever reads a Pat Stack contract, at the cost of two policies
      per repository that drift apart and policy hidden in a dot-directory.
  - id: share-with-rename-map
    label: Share by default, with a per-repository rename map
    summary: >-
      Repositories with a harmful collision rename the contract file, at the
      cost of a repository configuration file that steers discovery.
recommended: share-files
rationale: >-
  One policy for every reviewer is a feature, because the execution layer is
  the documentation. A rename map would need the repository configuration file
  that ADR-0009 avoids.
---

# ADR-0021: Shared vendor filenames

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Under the proposed locations ([ADR-0009](0009-knowledge-locations-and-discovery.md)), a contract's filename is its contract type upper-cased plus `.md`, at the root of its scope root (PS-CNT-002, owned by [`core/INFORMATION-CONTRACTS.md`](../../core/INFORMATION-CONTRACTS.md)). The contract types INTENT anticipates therefore produce `REVIEW.md`, `ARCHITECTURE.md`, `SECURITY.md`, `TESTING.md` and similar names at the repository root.
- Some of these names are already read by other tools, with their own semantics and trust models ([`docs/reports/REVIEW md file in Claude Code.md`](../reports/REVIEW%20md%20file%20in%20Claude%20Code.md)):
  - Claude Code Review "reads `REVIEW.md` from the pull request's base branch or from the default branch, never from the pull request's own changes", honours relaxing instructions only when that branch is protected, and skips the whole root file when it and its includes hold more than 64 Markdown links or reach 150,000 bytes combined.
  - GitHub Copilot code review reads its instruction files, including `REVIEW.md`, from the pull request head: "the same REVIEW.md edit in a PR changes Copilot's review of that PR and is ignored by Claude's."
  - Qodo reads `REVIEW.md` natively; Kilo reads the near-miss `REVIEWS.md`.
  - `SECURITY.md` is GitHub's repository security policy file, which GitHub surfaces to people looking for how to report a vulnerability.
- Pat Stack's own trust model for repository contracts is independent of all of these: repository Pat Stack documents are admitted at the trusted revision, with the working tree admitted only by an explicit in-run choice ([ADR-0011](0011-trusted-revision.md)).
- Pat Stack contracts are Markdown with YAML front matter and `patstack-decision` fenced blocks ([ADR-0006](0006-contract-representation.md), [ADR-0007](0007-decision-record-placement.md)). To a tool that does not know Pat Stack, the front matter and the blocks are text without special meaning; the rules section reads as ordinary instructions.
- The reserved contract types (PS-CNT-010) already exclude names that belong to host memory files and repository conventions (`agents`, `claude`, `gemini`, `readme`, `license`, `licence`, `changelog`, `contributing`, `codeowners`), so those collisions cannot occur.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.5 lists `REVIEW.md`, `ARCHITECTURE.md`, `SECURITY.md` and other plain names as "proposed initial conventions", and s.11 shows `REVIEW.md` at the repository root. INTENT s.1 adds the observation that frames this ADR: "If you don't want your documentation to become stale, make sure that your execution layer is your documentation." INTENT does not consider other tools reading the same files. No earlier ADR decides this.

## Question

Pat Stack contract filenames such as `REVIEW.md` and `SECURITY.md` are also read by vendor tools with other semantics and trust models, so should Pat Stack share those files or use separate ones?

## Options

### Option A: Share the files and document the collisions (`share-files`)

Contracts keep their plain names. Their bodies stay readable as plain instructions, so vendor reviewers that read the same file apply the same policy in their own way. Known collisions are documented: `SECURITY.md` doubles as GitHub's security policy file, so a Pat Stack `security` contract also has to tell people how to report a vulnerability; `REVIEW.md` is read by Claude Code Review from the base or default branch but by GitHub Copilot code review from the pull request head, the opposite trust model, so a pull request's own `REVIEW.md` edit changes Copilot's review of that pull request and changes neither Claude Code Review nor Pat Stack's unattended runs.

- Consequences: one policy for every reviewer, human or automated; no second file to keep in sync; Pat Stack's trust model is unaffected, because Pat Stack reads at the trusted revision whatever vendors do.
- Risks: vendor tools apply Pat Stack rules with their own severity vocabularies and branch rules, so the same rule can be enforced differently by different tools; front matter and decision blocks are noise to vendor readers; vendor limits (link counts, sizes) can make a vendor skip a long contract; a contract written for Pat Stack can change a vendor reviewer's behaviour in ways its author did not intend.

### Option B: Namespaced files such as `.patstack/review.md` (`namespaced-files`)

Pat Stack contracts live under a Pat Stack-specific name or directory that no vendor reads.

- Consequences: no collision and no unintended effect on vendor tools.
- Risks: a repository then holds two review policies, the vendor reviewer's and Pat Stack's, which drift apart; policy hidden in a dot-directory works against "policy lives with the work"; it abandons the uniform filename rule of [ADR-0009](0009-knowledge-locations-and-discovery.md) in favour of a per-scope Pat Stack directory, which that ADR's option C describes and does not recommend.

### Option C: Share by default, with a per-repository rename map (`share-with-rename-map`)

Contracts use plain names unless a repository file maps a contract type to another filename.

- Consequences: a repository with a harmful collision, for example an existing `SECURITY.md` it wants to keep separate, can rename the contract.
- Risks: the map is a repository configuration file, which [ADR-0009](0009-knowledge-locations-and-discovery.md) avoids because a repository could then steer discovery; the mapping from topic to file stops being a pure function; tools have to read the map before they can find any contract.

## Other option

The maintainer may describe a different approach, for example option A with `security` added to the reserved contract types so that `SECURITY.md` never collides. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. One policy for every reviewer is a feature, in line with INTENT's principle that the execution layer is the documentation: a rule written once reaches Pat Stack skills and vendor reviewers alike. The collisions are real but bounded, and Pat Stack's own trust model does not depend on how vendors read the files. A rename map would need the repository configuration file that [ADR-0009](0009-knowledge-locations-and-discovery.md) avoids. Where one collision proves harmful in practice, a skill author can choose a different contract type name for that capability without changing this rule.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/INFORMATION-CONTRACTS.md` (area CNT) keeps plain filenames, lists the reserved contract types, and documents the known collisions in its section on contract types and filenames.
- Templates and reference standards for the reference skills of INTENT Phase 3 are written so that their bodies read sensibly to vendor reviewers.
- Choosing option B replaces the uniform filename rule with a Pat Stack directory at every scope. Choosing option C adds a repository configuration file to the discovery order.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-CNT-010
