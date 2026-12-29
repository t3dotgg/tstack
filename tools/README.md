# patstack validate

Pat Stack describes how AI agent skills declare what they do, and how a project writes down its rules and decisions in files those skills read. `patstack validate` checks such files against the written specification in [`core/`](../core/). It reads them and reports; it changes nothing.

It accepts five kinds of file:

| Kind              | What it is                                                                              |
| ----------------- | --------------------------------------------------------------------------------------- |
| `skill-manifest`  | a skill's `patstack.yaml`                                                               |
| `contract`        | a Markdown file of rules and decisions for a repository or a user, such as `REVIEW.md`  |
| `baseline`        | the same, published by an organization or a team                                        |
| `decision-record` | one decision in a file of its own, YAML or JSON, or in the front matter of a `.md` file |
| `run-report`      | the JSON file in which a skill reports what one run did                                 |

## Running it

It needs Node 26 or later. There is no build step.

```sh
cd tools
pnpm install
cd ..
node tools/src/cli.ts validate <file>... --evaluation-date YYYY-MM-DD
```

## Example

Run from the repository root, on a decision record whose `value` disagrees with the option it says was selected:

```sh
node tools/src/cli.ts validate \
  schemas/fixtures/invalid/decision-record/012-value-disagrees-with-selected.yaml \
  --evaluation-date 2026-12-28
```

It exits with code 1 and prints:

```json
{
  "tool": "patstack validate",
  "core": "0.1",
  "evaluation_date": "2026-12-28",
  "documents": [
    {
      "path": "schemas/fixtures/invalid/decision-record/012-value-disagrees-with-selected.yaml",
      "source": null,
      "kind": "decision-record",
      "schema_valid": true,
      "checks": [
        {
          "check": "CHK-013",
          "status": "pass",
          "violations": [],
          "not_checked": []
        },
        {
          "check": "CHK-025",
          "status": "pass",
          "violations": [],
          "not_checked": []
        },
        {
          "check": "CHK-027",
          "status": "fail",
          "violations": [
            {
              "assertion": "option-value",
              "message": "/value: not the value of option \"three\"",
              "line": null,
              "pointer": "/value"
            }
          ],
          "not_checked": []
        }
      ]
    }
  ],
  "not_implemented": ["CHK-029", "CHK-031", "CHK-033"],
  "summary": {
    "documents": 1,
    "failed": 1
  }
}
```

The output is always JSON on standard output, errors included.

- `status` is `pass`, `fail` or `not-applicable`.
- `schema_valid` says whether the data could be read and matches its schema. It is `null` for a file written for another core version, which this version's schema cannot judge, or `false` when such a file also breaks the YAML subset.
- `source` is the file's place under a root, such as `repo:REVIEW.md`, or `null`.
- `not_checked` lists the parts of a check that could not be run.
- A violation whose `assertion` is `schema` is one that `schema_valid` already reports. A check that fails for nothing else is left out of a fixture's `failed_checks` ([CONFORMANCE section 3.3](../core/CONFORMANCE.md#33-expectationsjson)).
- `not_implemented` lists the checks that would apply to these files but do not exist yet.
- `summary.failed` counts the files with at least one failing check.

## Options

| Option                         | Meaning                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--evaluation-date YYYY-MM-DD` | Required. The date on which expiry is judged. The tool never reads the clock, so the same command gives the same result on any day.                                                                                                                                                                                                |
| `--kind <kind>`                | One of the five kinds. Normally a file says what it is in its `patstack:` tag; use this for a file too broken to say. It applies to every file of the command.                                                                                                                                                                     |
| `--repo-root <dir>`            | The repository the files belong to. Enables the checks of where a file sits and what it is called.                                                                                                                                                                                                                                 |
| `--user-root <dir>`            | The directory holding a user's own contracts and the installed `profiles/organization/<id>/` and `profiles/team/<id>/` baselines. Enables the location checks there, and the check that a repository contract does not copy a mandatory organization rule. When `--repo-root` is also given, it must not be inside the repository. |
| `--manifest <file>`            | The manifest of the skill whose run reports are checked. See [Run reports](#run-reports).                                                                                                                                                                                                                                          |

An option cannot be given twice.

Only files are accepted, never directories: finding documents is not something this tool does yet.

**Templates and reference standards that live inside a repository are validated without `--repo-root`.** They are a skill's starting material, not the repository's own contracts, so judged as part of the repository they look misplaced. Their place is checked together with the whole skill package, which this tool does not do yet.

With `--user-root`, the installed organization baselines are read when a repository contract has to be compared with them. If one of them is broken, the command stops with `invalid-baseline` rather than compare against it. Validate the baseline itself to see what is wrong with it. A Markdown file directly in `profiles/organization/`, outside every profile directory, stops the command the same way (a `README.md` or another reserved name is fine there): move it into its profile directory.

If no organization baseline is installed under the user root, there is nothing to compare with and CHK-030 is `not-applicable`. If you expected a comparison, check the path you gave to `--user-root`.

## Run reports

```sh
node tools/src/cli.ts validate report.json --manifest path/to/patstack.yaml --evaluation-date YYYY-MM-DD
```

A run report is a claim that an agent makes about its own run. The checks say whether the claim holds together: whether the outcome follows from the stages and the checks, whether a human approved every write, whether every decision came from a source that may be used. **They cannot say whether the claim is true.** That takes a comparison with what really happened, which is the work of the behavioural harness, and it does not exist yet.

Without `--manifest` the report is still checked, except for what only the manifest can tell: the mode the run had to take, the checks it had to report and the effects the skill declares. The output names these under `not_checked`. A manifest that is broken, or that is of another skill or version than the report, stops the command, because a report judged by the wrong manifest would get a wrong answer.

The file has to be JSON. YAML that is not JSON is a violation, and so is a key given twice. A report of another core version fails CHK-053, and no other check runs on it.

## Exit codes

| Code | Meaning                                                            |
| ---- | ------------------------------------------------------------------ |
| `0`  | No violations.                                                     |
| `1`  | At least one file has a violation.                                 |
| `2`  | No result: the output is `{"tool", "error": {"code", "message"}}`. |

| Error code              | Cause                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `usage`                 | Wrong arguments, or a file or directory that cannot be read.                                |
| `unknown-kind`          | A file has no readable `patstack:` tag and no `--kind` was given.                           |
| `unsupported-kind`      | A file is tagged as a kind this tool does not handle.                                       |
| `invalid-manifest`      | The file given to `--manifest` fails the checks of a manifest.                              |
| `manifest-mismatch`     | A run report is of another skill, or another version of it, than the manifest.              |
| `invalid-baseline`      | An installed organization baseline is broken or misplaced, or a profile link leads nowhere. |
| `context-in-repository` | The user root or an installed profile leads into the repository.                            |
| `internal`              | A fault in the tool.                                                                        |

A file that cannot be taken is never skipped: every such file is named, and no results are printed.

## What is not checked

**A clean result is not a claim that a skill conforms to Pat Stack.** It says only that the checks listed in the output found nothing in the files you named.

Not implemented:

| Checks                                | What they would cover                    |
| ------------------------------------- | ---------------------------------------- |
| CHK-029                               | Changes between revisions of a document. |
| CHK-031                               | Whether an exception to a rule is valid. |
| CHK-033                               | A scan for secrets.                      |
| CHK-001, 003, 007, 008, 010, 012, 015 | A skill package as a whole.              |

Implemented only in part, and reported under `not_checked`: CHK-004, 005, 011, 014 and 016 need the rest of the skill package, and CHK-021 needs a root to judge a filename and placement. CHK-030 compares rules and `derived_from` references with the `must` items of the organization baselines, but does not check that a `derived_from.ref` resolves to an installed item (`derived-from-resolution`). It reports `not-applicable` without `--user-root`, when no organization baseline is installed under it, for a contract in the user root or in a profile, and for a contract without front matter or of another core version. CHK-032 reports `not-applicable` for a baseline that is not in a profile directory under `--user-root`.

A run report does not show everything its checks would need. The parts below are reported under `not_checked` when they apply:

| Check   | Under `not_checked`     | What the report does not show                                                                                                                                                               |
| ------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CHK-041 | `mode-table`            | Without `--manifest`: which contract is the skill's primary one.                                                                                                                            |
| CHK-041 | `working-tree-contract` | The operator chose the content of the working tree, and the report lists no contract from it. So the contract is either unchanged or deleted there, and each gives another mode.            |
| CHK-042 | `question-paths`        | Which paths a question concerned, when the topic is resolved for some paths only. Only the text of the question says so.                                                                    |
| CHK-045 | `items-shown`           | Which items the operator saw before approving a write. Only the text of the question says so.                                                                                               |
| CHK-046 | `written-topics`        | The topic of a written item that neither resolves a topic in the report nor is displaced there by something that does.                                                                      |
| CHK-046 | `write-origin`          | What produced a written item, when an answer for this task only can have done so, and so can something else, such as the repair of an invalid file.                                         |
| CHK-047 | `declared-checks`       | Without `--manifest`: which checks the skill declares, and which topic each takes its command from. A command from the repository is then recognized only by the `source` the report gives. |
| CHK-047 | `refused-bootstrap`     | Whether a refused write was the proposed contract, which ends the run. This happens without `--manifest`, and when the proposal can have been empty.                                        |
| CHK-047 | `command-source`        | Whether a command came from the repository: nothing in the report resolves its topic, or a final `persist` ran and the run wrote the file that holds the record.                            |
| CHK-047 | `allow-repo-commands`   | Whether a non-interactive run was allowed to run commands that come from the repository.                                                                                                    |
| CHK-048 | `declared-effects`      | Without `--manifest`: the effects the skill declares.                                                                                                                                       |
| CHK-050 | `free-text-paths`       | Whether text or a command argument holds an absolute path, which looks like other text, such as part of a URL.                                                                              |
| CHK-052 | `domain-severity`       | The severity of the skill's own findings, which its `SKILL.md` defines.                                                                                                                     |

One case is accepted without proof: an interactive run may say it was `cancelled` although no stage was skipped for it, because an operator who stops the run in its last stages leaves no other trace.

Some rules of the core have no check yet, so a file that breaks one of them passes in silence:

- a date that no calendar has, such as `2027-02-30`;
- two entries of `baselines[]` with the same `source`, of a manifest's `contracts[]` with the same `contract`, or of its `tools[]` with the same `id` (the schema refuses only entries that are identical);
- a `patstack:` tag inside a record embedded in a contract or baseline;
- a `superseded_by` that names a record which is only proposed;
- a `{{placeholder}}` in front matter;
- the `supersedes`, `superseded_by` and `derived_from` of a decision record in a file of its own;
- in a run report: an answer that is not one of the options, two questions or two findings with the same `id`, an entry for a check that the manifest does not declare, a missing entry for a check that is not required, and a stage that ran after the operator ended the run;
- also in a run report: an answer kept at one scope but written at another, a deferred write that the final `persist` did not ask about, another write after the proposed contract was refused, a repository command that the operator repeated as an answer for this task and that ran without an approval, an `assumed` answer in an interactive run, an `assumed` answer to a conflict, and an item from a working tree whose content the operator did not accept.

The behaviour of a skill when it runs is not tested by anything here. The repository's checks on itself, such as CHK-064 (the rules for its ADRs), are not part of this command: an ADR is validated here as a decision record and nothing more.

## Development

Run from inside `tools/`:

```sh
pnpm verify
```

It runs type checking, linting, the format check and the tests. The tests include every fixture, each of which has to give exactly its expected result.
