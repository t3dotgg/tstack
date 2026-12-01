#!/usr/bin/env python3
"""A stand-in for `gh`, for gate's selftest and unit tests only.

GitHub can't be part of a test, so this serves fixture JSON from the folder in
$FAKE_GH_DIR. The gate's own logic, git and the test-integrity scan stay real.
It is strict: a call for another PR or repo, an unknown --json field, or an
unsupported command fails the way gh does, so a gate that asks the wrong question
fails its tests instead of getting the right answer anyway.

Files in $FAKE_GH_DIR:
  pr.json           the GraphQL pullRequest node (number, url, headRefOid, ...)
  checks.json       rows like `gh pr checks --json name,bucket,link`
  required.json     list of required check names for the base branch
  repo.json         {"squashMergeAllowed": bool, "mergeCommitAllowed": bool, "rebaseMergeAllowed": bool}
  merged.txt        written by a `gh pr merge` that succeeds, with its arguments, one per line
  merge_attempts.jsonl  every `gh pr merge` call, successful or not, one JSON argument list per line
  checks_error.txt  when present, `gh pr checks` fails with this message, as gh does
  protection_status.txt  HTTP status for classic branch protection (404 none, 403 not an admin)
  auto_clean_error  when present, `gh pr merge --auto` fails as GitHub does on a PR that can merge now
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

REPO = 'owner/app'
d = Path(os.environ['FAKE_GH_DIR'])
args = sys.argv[1:]


def load(name, default):
    p = d / name
    return json.loads(p.read_text()) if p.exists() else default


def fail(message: str, code: int = 1) -> None:
    print(message, file=sys.stderr)
    sys.exit(code)


def opt(flag: str) -> str | None:
    return args[args.index(flag) + 1] if flag in args and args.index(flag) + 1 < len(args) else None


def fields(allowed: set[str]) -> list[str]:
    raw = opt('--json')
    if raw is None:
        fail('fake gh: --json is required here (the gate reads JSON)')
    names = raw.split(',')
    unknown = [n for n in names if n not in allowed]
    if unknown:
        fail(f'Unknown JSON field: {unknown[0]!r}')
    return names


def selection(query: str) -> dict:
    """The field tree a GraphQL query selects: {field: subtree}, {} for a leaf. Arguments are skipped."""
    tokens = re.findall(r'\(|\)|\{|\}|[A-Za-z_][A-Za-z0-9_]*', re.sub(r'"[^"]*"|\$\w+:\s*\w+!?', ' ', query))
    pos = 0

    def block() -> dict:
        nonlocal pos
        fields: dict = {}
        last = None
        while pos < len(tokens):
            t = tokens[pos]
            pos += 1
            if t == '(':
                depth = 1
                while depth:
                    depth += {'(': 1, ')': -1}.get(tokens[pos], 0)
                    pos += 1
            elif t == '{':
                fields[last] = block()
            elif t == '}':
                return fields
            else:
                last = t
                fields.setdefault(t, {})
        return fields

    # Skip the operation header (query name and its variables) up to the first {.
    while pos < len(tokens) and tokens[pos] != '{':
        pos += 1
    pos += 1
    return block()


# Fields of the GitHub schema the gate reads that are objects or lists of objects. Selecting one without its
# sub-fields is a GraphQL error whatever the data holds (null, empty list, or populated).
OBJECT_FIELDS = {'repository', 'pullRequest', 'author', 'latestReviews', 'reviewThreads', 'nodes', 'comments',
                 'baseRef', 'target', 'viewer'}


def check_selections(tree: dict, path: str) -> None:
    for name, sub in tree.items():
        if name in OBJECT_FIELDS and not sub:
            fail(f"GraphQL: Field '{path}.{name}' must have selections (of an object type).")
        check_selections(sub, f'{path}.{name}')


def pick(value, tree: dict, path: str = 'pullRequest'):
    """Keep only the selected fields of value, recursively; lists are filtered item by item. Selecting an
    object field without naming its sub-fields is an error, as in GraphQL."""
    if not tree:
        if isinstance(value, dict) or (isinstance(value, list) and any(isinstance(v, dict) for v in value)):
            fail(f"GraphQL: Field '{path}' must have selections (of an object type).")
        return value
    if isinstance(value, list):
        return [pick(v, tree, path) for v in value]
    if isinstance(value, dict):
        return {k: pick(value[k], sub, f'{path}.{k}') for k, sub in tree.items() if k in value}
    return value


pr = load('pr.json', {})
number = str(pr.get('number', 7))


def check_target(positional: str | None) -> None:
    if positional != number:
        fail(f'GraphQL: Could not resolve to a PullRequest with the number of {positional}.')
    if opt('-R') not in (None, REPO):
        fail(f'GraphQL: Could not resolve to a Repository with the name {opt("-R")!r}.')


if args[:2] == ['api', 'graphql']:
    vals = dict(a.split('=', 1) for a in args if '=' in a and not a.startswith('query='))
    others = load('prs.json', {})
    if (vals.get('owner'), vals.get('name')) != tuple(REPO.split('/')) or vals.get('number') not in (number, *others):
        fail(f'GraphQL: Could not resolve to a PullRequest ({vals}).')
    pr = others.get(vals['number'], pr)
    # GraphQL returns only the fields the query selects, at every level: a field the gate forgot is absent.
    query = next(a[len('query='):] for a in args if a.startswith('query='))
    tree = selection(query)
    check_selections(tree, 'query')
    node = tree.get('repository', {}).get('pullRequest')
    if node is None:
        fail('fake gh: the query does not select repository.pullRequest')
    print(json.dumps({'data': {'viewer': {'login': 'agent'}, 'repository': {'pullRequest': pick(pr, node)}}}))
elif args[:1] == ['api'] and args[1] == f'repos/{REPO}/rules/branches/{pr.get("baseRefName", "main")}':
    print(json.dumps([{'type': 'required_status_checks',
                       'parameters': {'required_status_checks': [{'context': n} for n in load('required.json', [])]}}]))
elif args[:1] == ['api'] and args[1] == f'repos/{REPO}/branches/{pr.get("baseRefName", "main")}/protection/required_status_checks':
    # Classic protection: 404 when there is none, 403 when the caller is not an admin.
    status = (d / 'protection_status.txt').read_text().strip() if (d / 'protection_status.txt').exists() else '404'
    fail(f'gh: {"Not Found" if status == "404" else "Resource not accessible by integration"} (HTTP {status})')
elif args[:2] == ['pr', 'checks']:
    check_target(args[2] if len(args) > 2 else None)
    names = fields({'name', 'bucket', 'link', 'state', 'description', 'workflow', 'event', 'startedAt', 'completedAt'})
    if (d / 'checks_error.txt').exists():
        # How gh reports a failure to read checks: exit 1, nothing on stdout, the reason on stderr.
        fail((d / 'checks_error.txt').read_text().strip())
    # With --json, gh prints the rows and exits 0 whatever their buckets (cli v2.83.2, pkg/cmd/pr/checks/checks.go).
    print(json.dumps([{k: row.get(k, '') for k in names} for row in load('checks.json', [])]))
elif args[:2] == ['pr', 'view']:
    # `gh pr view` with no number means the current branch's PR.
    positional = args[2] if len(args) > 2 and not args[2].startswith('-') else None
    # prs.json holds other PRs on the same head branch, by number; only `gh pr view N` reaches them.
    other = load('prs.json', {}).get(positional) if positional is not None else None
    if positional is not None and other is None:
        check_target(positional)
    names = fields({'number', 'url', 'headRefName', 'baseRefName', 'baseRefOid', 'state'})
    print(json.dumps({k: (other or pr).get(k) for k in names}))
elif args[:2] == ['repo', 'view']:
    positional = args[2] if len(args) > 2 and not args[2].startswith('-') else None
    if positional not in (None, REPO):
        fail(f'GraphQL: Could not resolve to a Repository with the name {positional!r}.')
    info = {'nameWithOwner': REPO, **load('repo.json', {'squashMergeAllowed': True, 'mergeCommitAllowed': False,
                                                         'rebaseMergeAllowed': False})}
    names = fields(set(info))
    print(json.dumps({k: info[k] for k in names}))
elif args[:2] == ['pr', 'merge']:
    with (d / 'merge_attempts.jsonl').open('a') as log:
        log.write(json.dumps(args) + '\n')
    check_target(args[2] if len(args) > 2 else None)
    if '--admin' in args:
        fail('fake gh: --admin is never allowed')
    if '--auto' in args and (d / 'auto_clean_error').exists():
        # GitHub refuses auto-merge on a PR that can merge now (no merge queue).
        fail('GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)')
    (d / 'merged.txt').write_text('\n'.join(args) + '\n')
else:
    fail(f'fake gh: unsupported {args}', 2)
