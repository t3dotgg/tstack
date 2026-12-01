#!/usr/bin/env python3
"""A stand-in for the checkpoints skill's audit.py, for gate's selftest and unit tests only.

A real sweep needs an old and a new implementation, a contract and a capture of each, which
a gate test can't build. This answers `audit.py --handback <dir> --json` the way the real one
does, from <dir>/fake_audit.json: {"ok": bool, "exit": int, "coverage_unaudited": [...], "isolated": str}.
"isolated" is optional; when present it is copied to the answer ("NA" when an isolated sweep is not applicable),
and so are the optional "isolated_na_reason" ("nested" or "no_depth", as the real audit emits) and
"isolated_na_tool" (the old side's recorder, for "no_depth").
Anything else fails as the real one would on bad input.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

args = sys.argv[1:]
if len(args) != 3 or args[0] != '--handback' or args[2] != '--json':
    print(f'fake_audit: unsupported arguments {args}', file=sys.stderr)
    sys.exit(2)
control = json.loads((Path(args[1]) / 'fake_audit.json').read_text())
ok = bool(control['ok'])
names = ('run', 'directed') if control.get('isolated') == 'NA' else ('run', 'isolated', 'directed')
checks = [{'name': name, 'status': 'PASS' if ok else 'FAIL',
           'detail': f'{name} sweep passed' if ok else f'{name}: 1 changed-input group not explained in groups.json'}
          for name in names]
answer = {'ok': ok, 'checks': checks, 'runs': {}, 'coverage_unaudited': control.get('coverage_unaudited', [])}
for key in ('isolated', 'isolated_na_reason', 'isolated_na_tool'):
    if key in control:
        answer[key] = control[key]
print(json.dumps(answer, indent=2))
sys.exit(control.get('exit', 0 if ok else 1))
