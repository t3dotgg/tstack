# Run report checks: design

Slice 2 of the INTENT Phase 2 shared runtime. It teaches `patstack validate` to read run reports and to run CHK-040 to CHK-053 on them. Slice 1 is the [document validator](2026-12-28-document-validator-design.md); this design only states what is new.

## Why

A run report is a claim an agent makes about its own run. Its value is that a program can tell whether the claim holds together: that the outcome follows from the stages and checks, that every write was approved, that every resolution comes from a valid source (RUN-REPORT section 1). Until now no program did. This slice also completes the set of fixtures the validator handles, which is what CONFORMANCE section 3.3 asks of a conforming validator.

## Command

```
patstack validate <report>.json --evaluation-date YYYY-MM-DD [--manifest <file>]
```

- **`--manifest` names the skill manifest the run used.** CHK-041 needs it to know the primary contract, CHK-047 to know which checks are declared, and CHK-048 to know the declared effects. Without it, each runs the parts that need no manifest and lists the rest under `not_checked`.
- **The manifest has to be the right one.** When it is invalid, or when its `id` or `version` differs from the report's `skill`, the command stops with exit code 2. Judging a report against the wrong manifest would give a confident wrong answer.
- **The report has to be JSON.** RUN-REPORT section 2 says so. It is read like every other file, so that a key given twice is found, and then has to parse as JSON too.

## What each check asserts

Each check looks at the data itself and never relies on the schema having passed, because the fixtures expect both results. Data of the wrong type is the schema's problem and is skipped.

| Check | Asserted | Reported as not checked |
|---|---|---|
| CHK-040 | The stage sequence; each skip reason belongs to its stage and to the situation it names; every entry between a `blocked` or `failed` entry and `validate` is `skipped` with `upstream-blocked`; a `deferred` entry has a final `persist` after it that had something to write, unless the run stopped early; every blocked action names a finding of the report | |
| CHK-041 | `mode` follows the mode table; `bootstrap` is skipped, and for the right reason, exactly when the table says so | Without a manifest: `mode-table`. When the operator admitted the working tree and the report lists no contract from it: `working-tree-contract`, because the contract is either unchanged or deleted there |
| CHK-042 | No question on a topic that an item resolves, with the three exceptions of I3 | `question-paths`: when the topic is resolved for some paths only, the paths a question concerned are only in its prompt text |
| CHK-043 | Options, recommendation, rationale and persistence offer; topics of conflict and drift questions | |
| CHK-044 | Stage of each question by kind and target; one provisional question | |
| CHK-045 | Every write has an allowed scope that agrees with its path, a `persist` entry that ran, and an approval of that file, given by a human in this report; no excluded item is written | `items-shown`: which items a question showed is only in its prompt text |
| CHK-046 | No written item resolves a `task.` topic, or a topic whose answers were all kept at `task` scope | `written-topics`: a write lists item ids, so only the topic of an item that resolves it, or that is displaced by what resolves it, can be traced. `write-origin`: something else can also have produced the item, namely a drift or conflict answer, a changed approval, the repair or migration of the file, a correction, or a bootstrap that adopted what a reopened topic had |
| CHK-047 | The outcome, which is `cancelled` when the bootstrap proposal was refused; every required check has an entry with the declared `required` flag; a repository command ran only with an approval of that argv | Without a manifest: `declared-checks`. In a bootstrap mode, without a manifest or when the proposal can have been empty: `refused-bootstrap`. For a repository command in a non-interactive run: `allow-repo-commands`, a setting the report does not record. When nothing in the report resolves the topic of a command, or when a final `persist` ran and the run wrote the file of the record: `command-source` |
| CHK-048 | `observed` is within `declared`, or within an escalation that a human approved in this report; `declared` is what the manifest declares | Without a manifest: `declared-effects` |
| CHK-049 | A non-interactive run has no human answer and no write | |
| CHK-050 | At most one resolution per topic names no paths; every item reference in `resolved` and `overridden` has a valid source that is not `untrusted`; every proposal reference has a proposal accepted `task-only` or assumed; every task token exists; the proposals and task tokens that a finding cites exist too; every path field holds a token, and no token has a `..` segment | `free-text-paths`: absolute paths in prose cannot be told from other text such as URL paths |
| CHK-051 | A `blocking` finding with a basis rests on a binding `must` item; a `blocking` domain finding has a basis | |
| CHK-052 | The severity table of RUN-REPORT section 6 | `domain-severity`: owned by the skill's `SKILL.md` |
| CHK-053 | The schema, and the core version: nothing else would say that no check judged a report of another version | |

Three choices need a reason:

- **`cancelled` is accepted without proof in one case.** An operator who ends the run during `execute` or `validate` leaves no entry skipped with `cancelled`, so the report cannot show it. The check rejects `cancelled` only for a non-interactive run, where no operator answers (SKILL-CONTRACT section 6.2), and requires it as soon as an entry was skipped with `cancelled`.
- **A command's source is compared with `resolved`** when the manifest names the check's `command_topic`. Otherwise leaving out one field, or naming another source, would hide an unapproved repository command. `resolved` shows the end of the run, so when the record can have been written after the command ran, the check says `command-source` and accuses nobody.
- **The severity table is written in the code** and tested against the schema for every kind, code and severity, so the two cannot drift apart in silence.

## Structure

| Unit | New responsibility |
|---|---|
| `checks/report-lifecycle.ts` | CHK-040, 041, 047, 048, 049 |
| `checks/report-knowledge.ts` | CHK-042 to 046, 050 |
| `checks/report-findings.ts` | CHK-051, 052 |
| `checks/report.ts` | Runs them all, with CHK-053 |
| `manifest.ts` | Loads the manifest named by `--manifest` |

`types.ts`, `schemas.ts`, `validate.ts` and `main.ts` learn the fifth kind.

## How we know it is right

All 24 run report fixtures pass through the test that the other fixtures already use, with the manifest of their context. Four checks have no fixture that fails them today: CHK-041, 046, 048 and 050. Each gets one, because without it a second validator could leave the check out and still agree with every fixture. Unit tests change one thing in a valid fixture at a time.

## Not included

- Comparing a report with what really happened (the file system, the command log). That is the behavioural harness, which does not exist yet.
- The rest of a skill package, and discovery: slice 3.
- Rules of the core that no invariant I1 to I13 states, for example that a selected answer is one of the options offered.
