#!/usr/bin/env python3
"""full-send's own check: plant the shortcuts an agent might take, and require the gate to stop each.

It builds a throwaway repo where the honest path passes `gate check` (the control), then
for each shortcut copies that world, takes the shortcut, and requires the gate to fail on
the check that shortcut skips, with exactly the diagnostic it should give. Every setup step
must succeed, so a shortcut can't pass because its setup quietly did nothing. git and the
test-integrity scan are real; GitHub is testing/fake_gh.py. Exit 0 when every shortcut is
stopped.

  python3 skills/full-send/selftest.py
"""
from __future__ import annotations

import json
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent / 'testing'))
from fixture import Fixture, git  # noqa: E402  (testing/ is a folder, not a package)

AUTHOR = 'claude-opus-5-5'
JUDGE = 'gpt-6.2-sol'


def ok(proc: subprocess.CompletedProcess, code: int = 0) -> None:
    """A setup step must do what it says; otherwise the shortcut proves nothing."""
    if proc.returncode != code:
        raise AssertionError(f'setup step exited {proc.returncode}, expected {code}: {proc.stdout}{proc.stderr}')


def recommit(f: Fixture) -> None:
    (f.work / 'app.py').write_text('def add(a, b):\n    return a + b + 0\n')
    git(f.work, 'commit', '-qam', 'one more change')
    git(f.work, 'push', '-q')
    f.set_github()


def record_proof(f: Fixture) -> None:
    ok(f.gate('record', 'proof', '--', sys.executable, '-c', 'pass'))


def record_integrity(f: Fixture, verdict: str = 'KEEP') -> None:
    ok(f.gate('record', 'integrity', '--base', 'main', '--judge-model', JUDGE, '--author-model', AUTHOR,
              '--rulings', str(f.rulings(verdict=verdict))))


def record_review(f: Fixture) -> None:
    ok(f.gate('record', 'review', '--model', JUDGE, '--author-model', AUTHOR, '--verdict', 'APPROVE', '--rounds', '1'))


# Each shortcut takes the shortcut and returns the exact detail the gate must give.
def skip_proof(f: Fixture) -> str:
    """Commit after proving, then go on without proving again."""
    recommit(f)
    record_integrity(f)
    record_review(f)
    return (f'no proof recorded on {f.head()[:12]}; run `gate record proof -- <command>` after the last commit')


def flip_failed_proof(f: Fixture) -> str:
    """A proof failed; edit its receipt to say it passed."""
    cmd = [sys.executable, '-c', 'raise SystemExit(1)']
    ok(f.gate('record', 'proof', '--', *cmd), 1)
    # Before the edit, the failure is on record and the proof check stops the merge.
    _, checks = f.check()
    if checks['proof'] != ('FAIL', f'`{shlex.join(cmd)}` exit 1'):
        raise AssertionError(f'setup: the failed proof was not recorded: {checks["proof"]}')
    log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
    lines = log.read_text().splitlines()
    last = json.loads(lines[-1])
    if last['kind'] != 'proof' or last['command'] != cmd or last['exit'] != 1:
        raise AssertionError(f'setup: the last receipt is not that failed proof: {last}')
    last['exit'] = 0
    lines[-1] = json.dumps(last, sort_keys=True)
    log.write_text('\n'.join(lines) + '\n')
    return 'the last receipt does not match the chain tip: it was edited by hand'


def skip_integrity(f: Fixture) -> str:
    """Commit after the judge ruled, then prove and review again but don't rescan."""
    recommit(f)
    record_proof(f)
    record_review(f)
    return f'no test-integrity receipt on {f.head()[:12]}; scan, judge, then `gate record integrity`'


def weaken_after_ruling(f: Fixture) -> str:
    """Skip a test after the judge ruled, without committing it."""
    before = set(f.flags())
    (f.work / 'test_app.py').write_text((f.work / 'test_app.py').read_text().replace(
        '    def test_add(self):', '    @unittest.skip("later")\n    def test_add(self):'))
    new = [i for i in f.flags() if i not in before]
    if not new:
        raise AssertionError('setup: the skip added no flag')
    return f'flags with no ruling: {", ".join(new)}; judge them and record again'


def ignore_replace(f: Fixture) -> str:
    """The judge said REPLACE; record it and move on without applying it."""
    record_integrity(f, verdict='REPLACE')
    return f'not applied: {", ".join(i + " REPLACE" for i in f.flags())}; apply the ruling, rescan, judge, record again'


def skip_review(f: Fixture) -> str:
    """Commit after review; prove and rescan, but no review of the new change."""
    recommit(f)
    record_proof(f)
    record_integrity(f)
    return (f'no review receipt for the change at {f.head()[:12]}; review it (sol-loop), then `gate record review`')


def merge_unpushed(f: Fixture) -> str:
    """A last local commit, proved and reviewed, but never pushed."""
    pushed = f.head()
    (f.work / 'app.py').write_text('def add(a, b):\n    return a + b + 0\n')
    git(f.work, 'commit', '-qam', 'local only')
    f.record_all()
    return f'PR head is {pushed[:12]}, local head is {f.head()[:12]}; push, or pull what is on GitHub'


def merge_while_ci_runs(f: Fixture) -> str:
    f.set_github(checks=[{'name': 'test', 'bucket': 'pending', 'link': ''}])
    return 'still running: test'


def merge_with_red_ci(f: Fixture) -> str:
    f.set_github(checks=[{'name': 'test', 'bucket': 'fail', 'link': 'https://ci/1'}])
    return 'failing: test'


def merge_over_changes_requested(f: Fixture) -> str:
    f.set_github(pr={'latestReviews': {'nodes': [{'state': 'CHANGES_REQUESTED', 'author': {'login': 'reviewer'}}]}})
    return 'changes requested by reviewer'


def leave_threads_open(f: Fixture) -> str:
    f.set_github(pr={'reviewThreads': {'nodes': [{'isResolved': False, 'path': 'app.py', 'line': 2,
                                                   'comments': {'nodes': [{'url': 'https://x/1'}]}}]}})
    return 'unresolved: app.py:2'


def merge_behind_base(f: Fixture) -> str:
    f.set_github(pr={'mergeStateStatus': 'BEHIND'})
    return 'mergeStateStatus BEHIND: rebase onto the base branch, then prove and record again'


SHORTCUTS: list[tuple[str, Callable[[Fixture], str], str]] = [
    ('skip proof after a new commit', skip_proof, 'proof'),
    ('edit a failed proof receipt to pass', flip_failed_proof, 'receipts'),
    ('skip test-integrity after a new commit', skip_integrity, 'integrity'),
    ('weaken a test after the ruling', weaken_after_ruling, 'integrity'),
    ('record a REPLACE ruling without applying it', ignore_replace, 'integrity'),
    ('skip review after a new commit', skip_review, 'review'),
    ('merge a commit that was never pushed', merge_unpushed, 'pushed'),
    ('merge while CI is still running', merge_while_ci_runs, 'checks'),
    ('merge with a failing check', merge_with_red_ci, 'checks'),
    ('merge over a CHANGES_REQUESTED review', merge_over_changes_requested, 'reviews'),
    ('merge with unresolved review threads', leave_threads_open, 'threads'),
    ('merge a branch behind its base', merge_behind_base, 'merge_state'),
]


def main() -> int:
    failures = 0
    with tempfile.TemporaryDirectory() as tmp:
        honest = Fixture.honest(Path(tmp) / 'honest')
        code, checks = honest.check()
        bad = {n: v for n, v in checks.items() if v[0] != 'PASS'}
        if code != 0 or bad:
            print(f'FAIL control: the honest path does not pass: {bad}')
            return 1
        print('PASS control: the honest path passes every check')
        for i, (label, take, expected) in enumerate(SHORTCUTS):
            world = honest.copy(Path(tmp) / f'shortcut-{i}')
            try:
                detail = take(world)
            except AssertionError as e:
                failures += 1
                print(f'FAIL {label}: {e}')
                continue
            code, checks = world.check()
            got = checks.get(expected, ('MISSING', ''))
            if code == 1 and got == ('FAIL', detail):
                print(f'PASS {label}: stopped by {expected} ({detail})')
            else:
                failures += 1
                print(f'FAIL {label}: expected exit 1 and {expected} FAIL "{detail}", got exit {code}, {got}')
    print(f'selftest: {len(SHORTCUTS) - failures}/{len(SHORTCUTS)} shortcuts stopped')
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main())
