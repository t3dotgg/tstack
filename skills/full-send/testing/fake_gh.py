#!/usr/bin/env python3
"""A stand-in for `gh`, for gate's selftest and unit tests only.

GitHub can't be part of a test, so this serves fixture JSON from the folder in
$FAKE_GH_DIR. The gate's own logic, git and the test-integrity scan stay real.

Files in $FAKE_GH_DIR:
  pr.json        the GraphQL pullRequest node (without the data/repository wrapper)
  checks.json    rows like `gh pr checks --json name,bucket,link`
  required.json  list of required check names for the base branch
  repo.json      {"squashMergeAllowed": bool, "mergeCommitAllowed": bool, "rebaseMergeAllowed": bool}
  merged.txt     written by `gh pr merge` with its arguments, one per line
  checks_error.txt  when present, `gh pr checks` fails with this message, as gh does
"""
import json
import os
import sys
from pathlib import Path

d = Path(os.environ['FAKE_GH_DIR'])
args = sys.argv[1:]


def load(name, default):
    p = d / name
    return json.loads(p.read_text()) if p.exists() else default


if args[:2] == ['api', 'graphql']:
    print(json.dumps({'data': {'viewer': {'login': 'agent'}, 'repository': {'pullRequest': load('pr.json', {})}}}))
elif args[:1] == ['api'] and '/rules/branches/' in args[1]:
    print(json.dumps([{'type': 'required_status_checks',
                       'parameters': {'required_status_checks': [{'context': n} for n in load('required.json', [])]}}]))
elif args[:1] == ['api'] and '/protection/required_status_checks' in args[1]:
    # Classic protection: 404 when there is none, 403 when the caller is not an admin.
    status = (d / 'protection_status.txt').read_text().strip() if (d / 'protection_status.txt').exists() else '404'
    print(f'gh: {"Not Found" if status == "404" else "Resource not accessible by integration"} (HTTP {status})', file=sys.stderr)
    sys.exit(1)
elif args[:2] == ['pr', 'checks']:
    if (d / 'checks_error.txt').exists():
        # How gh reports a failure to read checks: exit 1, nothing on stdout, the reason on stderr.
        print((d / 'checks_error.txt').read_text().strip(), file=sys.stderr)
        sys.exit(1)
    # With --json, gh prints the rows and exits 0 whatever their buckets (cli v2.83.2, pkg/cmd/pr/checks/checks.go).
    print(json.dumps(load('checks.json', [])))
elif args[:2] == ['pr', 'view']:
    pr = load('pr.json', {})
    print(json.dumps({'number': pr.get('number', 1), 'url': pr.get('url', '')}))
elif args[:2] == ['repo', 'view']:
    print(json.dumps(load('repo.json', {'squashMergeAllowed': True, 'mergeCommitAllowed': False, 'rebaseMergeAllowed': False})))
elif args[:2] == ['pr', 'merge']:
    if '--auto' in args and (d / 'auto_clean_error').exists():
        # GitHub refuses auto-merge on a PR that can merge now (no merge queue).
        print('GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)', file=sys.stderr)
        sys.exit(1)
    (d / 'merged.txt').write_text('\n'.join(args) + '\n')
else:
    print(f'fake gh: unsupported {args}', file=sys.stderr)
    sys.exit(2)
