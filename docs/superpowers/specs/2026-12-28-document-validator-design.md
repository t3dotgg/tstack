# Document validator: design

Slice 1 of the INTENT Phase 2 shared runtime. It adds `patstack validate`, a command that runs the core's static checks on skill manifests, contracts, baselines and decision records.

## Why, and what comes after

Core 0.1 defines its checks precisely, but nothing runs them: 109 fixtures are verified by throwaway scripts and by hand. The validator comes first because everything else in Phase 2 consumes validated documents, and because it mostly encodes decisions that are already approved.

| Slice | Delivers | Depends on |
|---|---|---|
| **1 (this design)** | Validation of single documents | Nothing |
| 2 | Run report checks, CHK-040 to CHK-053 | 1 |
| 3 | Discovery and validation of installed sources, including the organization baseline block (PS-KNR-053) | 1 |
| 4 | Resolver | 3, and decisions on ADR-0010, 0011, 0012 and 0024 |

Checks that need a whole skill package (CHK-001, 003, 007, 008, 010, 012, 015) are not in any slice yet. No package exists to run them on; they fit naturally beside slice 3.

## What slice 1 checks

| Subject | Checks |
|---|---|
| Skill manifest | CHK-002, 004\*, 005\*, 006, 009, 011\*, 014\*, 016\* |
| Contract, baseline | CHK-013, 019, 020, 021, 022, 023, 024, 025, 026, 027, 028, 030\*, 032, 034 |
| Decision record, standalone or ADR front matter | CHK-013, 025, 027 |

\* Partly: the parts left out are reported as not checked. These are the carried core block (004), whether paths exist and anchors resolve (005), the other files of the package (011), the topics of the template's records (014), the content of `steps` sections (016) and whether `derived_from.ref` resolves (030).

Left out, and named in every result so the gap is visible:

- CHK-029 needs revision history.
- CHK-031 judges exceptions, whose rules are still a proposal (ADR-0012).
- CHK-033 needs a decision on which secret patterns to scan for. It only ever warns.

## Command

```
patstack validate <file>... --evaluation-date YYYY-MM-DD
                  [--kind <kind>] [--repo-root <dir>] [--user-root <dir>]
```

- **The date is required.** Tools never read the clock (PS-EXE-011).
- **The kind comes from the schema tag.** `--kind` overrides it, for files too broken to say what they are. A file with no readable tag and no `--kind` is a usage error that names the file; it is never skipped.
- **Only files are accepted.** Finding documents in a directory is discovery, which is slice 3.
- **Roots enable location checks.** With a root, the filename, the placement and a baseline's `profile` are checked, and `source` holds the path token. Without one, those parts are reported as not checked.
- **`--user-root` also supplies the installed baselines** that CHK-030 compares with. If one of them is invalid, the command stops with exit code 2: comparing against a broken baseline could report a copied mandatory rule as fine.

## Result

JSON on standard output, always, including for errors.

```json
{
  "tool": "patstack validate",
  "core": "0.1",
  "evaluation_date": "2026-12-28",
  "documents": [
    {
      "path": "REVIEW.md",
      "source": "repo:REVIEW.md",
      "kind": "contract",
      "schema_valid": true,
      "checks": [
        {
          "check": "CHK-023",
          "status": "fail",
          "violations": [
            {"assertion": "rule-label", "message": "…", "line": 21, "pointer": null}
          ],
          "not_checked": []
        }
      ]
    }
  ],
  "not_implemented": ["CHK-029", "CHK-031", "CHK-033"],
  "summary": {"documents": 1, "failed": 1}
}
```

- `status` is `pass`, `fail` or `not-applicable`.
- Exit code `0` means no violations, `1` means violations, and `2` means a usage or internal error. For `2` the output is `{"tool", "error": {"code", "message"}}`.
- A document written for an incompatible core version fails its version check (CHK-013, or CHK-004 for a manifest) and nothing else. `schema_valid` is `null`, because judging it against the wrong schema would call it malformed when it is only newer or older (PS-KNR-019). If the file also breaks the YAML subset, `schema_valid` is `false`.

## Structure

One private TypeScript package in `tools/`: a library with a thin command on top, so that slices 2 to 4 reuse the parsing. Node 26 runs the TypeScript directly, so there is no build step and no compiled output to keep in sync.

| Unit | Responsibility |
|---|---|
| `yaml.ts` | Reads the Pat Stack YAML subset |
| `schemas.ts` | Loads the six schemas and validates against them |
| `grammar.ts` | Splits a Markdown document into front matter, headings, rules and records |
| `checks/` | One module per subject: manifest, document, record |
| `location.ts` | Works out where a file sits relative to the roots |
| `baselines.ts` | Loads installed baselines for CHK-030 |
| `validate.ts` | Runs the applicable checks on one file |
| `main.ts`, `cli.ts` | Arguments, output and exit code |

`cd tools && pnpm verify` runs type checking, linting, formatting and tests. It is the repository's canonical verification command.

## How we know it is right

`EXPECTATIONS.json` is the acceptance test. For all 85 manifest, contract, baseline and decision record fixtures, the validator has to produce the listed `schema_valid` and exactly the listed `failed_checks` among those it implements. The 25 ADRs are a second test on real files. Each parser and check also has its own unit tests, because fixtures cover one case per mechanism.

## Findings that shaped the design

Tested against the real libraries and schemas:

- **The `yaml` package does not enforce our subset alone.** It accepts anchors, tags, merge keys and non-string keys without an error, so `yaml.ts` rejects each of them itself.
- **Ajv's strict mode rejects our schemas** over `strictRequired`, a style rule that conflicts with `if`/`then`. That one option is turned off; the rest of strict mode passes.
- **TypeScript is pinned to 6.0.3,** because the current `typescript-eslint` does not support version 7.
- **pnpm is pinned to 11.25.0.** pnpm 12 fails on this machine because the installed Corepack (0.34) is too old for it. Nothing on the machine has to change.

## Changes to the core text

The phase that ships only specifications ends with this pull request, so the statements that no validator exists or that tooling must not be committed are updated. ADR-0003 stays as it is: it governed the foundation phase. **No skill can claim conformance yet,** because that also needs a behavioural harness.

One check also needs its wording fixed. Fixture `013-undeclared-command-topic` expects CHK-014 to fail, but CHK-014's text only covers topics used by the template's records. PS-PKG-013 supports the fixture, so the text gains "and every `command_topic`".

## Not included

Continuous integration, publishing to npm, automatic fixes and human-readable output. CI is the obvious next step once `pnpm verify` exists.
