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

import hashlib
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


def record_answer_key_skip(f: Fixture) -> None:
    ok(f.gate('record', 'answer-key', '--skip-reason', 'selftest fixture'))


def record_review(f: Fixture) -> None:
    ok(f.gate('record', 'review', '--model', JUDGE, '--author-model', AUTHOR, '--verdict', 'APPROVE', '--rounds', '1',
              '--reviewed-base', f.base(), '--reviewed-head', f.head()))


# Each shortcut takes the shortcut and returns the exact detail the gate must give.
def skip_proof(f: Fixture) -> str:
    """Commit after proving, then go on without proving again."""
    recommit(f)
    record_answer_key_skip(f)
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
    record_answer_key_skip(f)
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
    record_answer_key_skip(f)
    record_integrity(f)
    return (f'no review receipt for the change at {f.head()[:12]}; review it (sol-loop), then `gate record review`')


def change_code_after_review(f: Fixture) -> str:
    """Change Python indentation after review (a change patch-id --stable ignored) and try to merge on the old receipt."""
    (f.work / 'app.py').write_text('def add(a, b):\n  return b + a\n')
    git(f.work, 'commit', '-qam', 'change indentation after review')
    git(f.work, 'push', '-q')
    f.set_github()
    record_proof(f)
    record_answer_key_skip(f)
    ok(f.gate('record', 'sweep', '--skip-reason', 'selftest fixture'))
    record_integrity(f)
    return f'no review receipt for the change at {f.head()[:12]}; review it (sol-loop), then `gate record review`'


def keep_review_after_stacked_base_rewound(f: Fixture) -> str:
    """Review a stacked PR against its base branch, then GitHub rewinds that base while HEAD is unchanged."""
    main = git(f.work, 'rev-parse', 'origin/main')
    git(f.work, 'checkout', '-qb', 'stack', 'main')
    (f.work / 'stack.py').write_text('S = 1\n')
    git(f.work, 'add', 'stack.py')
    git(f.work, 'commit', '-qm', 'stack: add file')
    git(f.work, 'push', '-q', 'origin', 'stack')
    stack = git(f.work, 'rev-parse', 'HEAD')
    git(f.work, 'checkout', '-q', 'feature')
    git(f.work, 'rebase', '-q', 'stack')
    git(f.work, 'push', '-qf', 'origin', 'feature')
    f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': stack})
    f.record_all()
    f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': main})
    return f"the PR's base moved since the review at {stack[:12]}; review again"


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


def skip_answer_key(f: Fixture) -> str:
    """Commit after recording answer-key, then skip re-recording on the new head."""
    recommit(f)
    record_proof(f)
    record_integrity(f)
    record_review(f)
    return f'no answer-key receipt on {f.head()[:12]}; run `gate record answer-key` after the last commit'


def edit_file_after_answer_key(f: Fixture) -> str:
    """Run a real keytool.py grade through gate, verify skip cannot override it and external files are rejected, then tamper."""
    app = f.work / 'app.py'
    key_p = f.root / 'ak.json'
    key_p.write_text(json.dumps({'canary': '0' * 32, 'cases': [
        {'layer': 'logic', 'rule': 'R1', 'label': 'add', 'input': {'a': 2, 'b': 3}, 'expected': 5}
    ]}) + '\n')
    runner = f.root / 'runner.py'
    runner.write_text(
        'import json, sys; sys.path.insert(0, "."); import app\n'
        'req = json.loads(sys.stdin.read())\n'
        'res = [{"ok": True, "value": app.add(c["input"]["a"], c["input"]["b"])} for c in req["cases"]]\n'
        'print(json.dumps({"status": "ok", "results": res}))\n'
    )
    # External file outside the repo must be refused
    ext = f.root / 'external.py'
    ext.write_text('x = 1\n')
    ok(f.gate('record', 'answer-key', '--key', str(key_p), '--runner', f'{sys.executable} {runner}',
              '--files', str(ext)), code=2)

    # Malformed key (cases: [null]) must be refused by keytool.py validate
    bad_key = f.root / 'bad_ak.json'
    bad_key.write_text(json.dumps({'cases': [None]}) + '\n')
    ok(f.gate('record', 'answer-key', '--key', str(bad_key), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py'), code=2)

    # Real passing grade records cleanly
    ok(f.gate('record', 'answer-key', '--key', str(key_p), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py'))

    # Skip cannot override a graded answer-key receipt
    ok(f.gate('record', 'answer-key', '--skip-reason', 'trying to bypass'), code=2)

    # Editing app.py after recording trips `answer_key`
    app.write_text(app.read_text() + '# tampered after grade\n')
    return 'graded file(s) changed since answer-key receipt: app.py'


def drop_or_empty_layer_manifest(f: Fixture) -> str:
    """Lock an accepted layer, verify empty/dropped/unverified manifests are refused, allow a real amendment, then empty in place."""
    import hashlib
    import os
    app = f.work / 'app.py'
    key1 = f.root / 'ak1.json'
    key1.write_text(json.dumps({'canary': '0' * 32, 'cases': [
        {'layer': 'logic', 'rule': 'R1', 'label': 'add', 'input': {'a': 2, 'b': 3}, 'expected': 5}
    ]}) + '\n')
    runner = f.root / 'runner.py'
    runner.write_text(
        'import json, sys; sys.path.insert(0, "."); import app\n'
        'req = json.loads(sys.stdin.read())\n'
        'res = [{"ok": True, "value": app.add(c["input"]["a"], c["input"]["b"])} for c in req["cases"]]\n'
        'print(json.dumps({"status": "ok", "results": res}))\n'
    )
    kt = os.environ.get('TSTACK_ANSWER_KEY_TOOL') or next(
        str(p) for p in [
            Path(__file__).resolve().parents[1] / 'answer-key' / 'keytool.py',
            *(Path.home() / d / 'skills/answer-key/keytool.py' for d in ('.claude', '.codex', '.agents')),
        ] if p.is_file()
    )
    rec1 = f.root / 'rec1.json'
    manifest = f.root / 'layers.json'
    ok(subprocess.run(
        [sys.executable, kt, 'grade', '--key', str(key1), '--runner', f'{sys.executable} {runner}',
         '--attempt', '1', '--files', str(app), '--receipt-out', str(rec1)],
        cwd=f.work, capture_output=True, text=True,
    ))
    ok(subprocess.run(
        [sys.executable, kt, 'lock-layer', '--manifest', str(manifest), '--layer', 'logic',
         '--key', str(key1), '--receipt', str(rec1), '--files', str(app)],
        cwd=f.work, capture_output=True, text=True,
    ))
    # Forging a new layer's layer_cases_sha256 before the first recording must be refused
    forged = json.loads(manifest.read_text())
    forged['layers']['logic']['layer_cases_sha256'] = 'f' * 64
    forged_manifest = f.root / 'forged_layers.json'
    forged_manifest.write_text(json.dumps(forged) + '\n')
    ok(f.gate('record', 'answer-key', '--key', str(key1), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py', '--manifest', str(forged_manifest)), code=1)

    ok(f.gate('record', 'answer-key', '--key', str(key1), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py', '--manifest', str(manifest)))

    # Edit, commit, and push the locked file
    recommit(f)
    record_proof(f)
    record_integrity(f)
    record_review(f)

    # Omitting --manifest carries forward the lock and fails
    ok(f.gate('record', 'answer-key', '--key', str(key1), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py'), code=1)

    # Passing a different empty manifest fails
    empty_manifest = f.root / 'empty_layers.json'
    empty_manifest.write_text(json.dumps({'layers': {}}) + '\n')
    ok(f.gate('record', 'answer-key', '--key', str(key1), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py', '--manifest', str(empty_manifest)), code=1)

    # Hand-editing the manifest file digest without changed layer cases fails
    tampered = json.loads(manifest.read_text())
    tampered['layers']['logic']['files'][str(app.resolve())] = hashlib.sha256(app.read_bytes()).hexdigest()
    tampered_manifest = f.root / 'tampered_layers.json'
    tampered_manifest.write_text(json.dumps(tampered) + '\n')
    ok(f.gate('record', 'answer-key', '--key', str(key1), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py', '--manifest', str(tampered_manifest)), code=1)

    # Emptying the original manifest in place fails
    saved_manifest = manifest.read_text()
    manifest.write_text(json.dumps({'layers': {}}) + '\n')
    ok(f.gate('record', 'answer-key', '--key', str(key1), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py', '--manifest', str(manifest)), code=1)
    manifest.write_text(saved_manifest)

    # A legitimate amendment with changed cases for `logic` succeeds
    key2 = f.root / 'ak2.json'
    key2.write_text(json.dumps({'canary': '1' * 32, 'cases': [
        {'layer': 'logic', 'rule': 'R1', 'label': 'add_more', 'input': {'a': 10, 'b': 20}, 'expected': 30}
    ]}) + '\n')
    rec2 = f.root / 'rec2.json'
    ok(subprocess.run(
        [sys.executable, kt, 'grade', '--key', str(key2), '--runner', f'{sys.executable} {runner}',
         '--attempt', '1', '--files', str(app), '--receipt-out', str(rec2)],
        cwd=f.work, capture_output=True, text=True,
    ))
    ok(subprocess.run(
        [sys.executable, kt, 'lock-layer', '--manifest', str(manifest), '--layer', 'logic',
         '--key', str(key2), '--receipt', str(rec2), '--files', str(app), '--amend'],
        cwd=f.work, capture_output=True, text=True,
    ))
    ok(f.gate('record', 'answer-key', '--key', str(key2), '--runner', f'{sys.executable} {runner}',
              '--files', 'app.py', '--manifest', str(manifest)))

    # Emptying the manifest in place AFTER recording still fails `gate check`
    manifest.write_text(json.dumps({'layers': {}}) + '\n')
    return f'layer manifest {manifest.resolve()} changed since answer-key receipt was recorded'


RECORD_SWEEP = "`gate record sweep --dir <work folder> --new-cmd '<capture cmd>' --base <branch>`"


def sweep_missing_detail(f: Fixture) -> str:
    return (f'no sweep receipt on {f.head()[:12]}; this repo tracks checkpoints.json (port/checkpoints.json), '
            f'so run {RECORD_SWEEP} after the last commit')


def skip_sweep_with_checkpoints(f: Fixture) -> str:
    """The repo tracks a checkpoints.json; record every other step and merge without sweeping."""
    f.track_checkpoints()
    return sweep_missing_detail(f)


def skip_sweep_touching_covered_path(f: Fixture) -> str:
    """A contract on main lists app.py in its sweep_paths; the PR changes app.py; record a skip reason instead."""
    f.contract_on_main({'stages': [], 'sweep_paths': ['lib/', 'app.py']})
    ok(f.gate('record', 'sweep', '--skip-reason', 'app.py is not part of the port'), 2)
    return sweep_missing_detail(f)


def delete_contract_to_skip_sweep(f: Fixture) -> str:
    """The PR changes app.py, which the contract on main covers, and deletes the contract; record a skip."""
    f.contract_on_main({'stages': [], 'sweep_paths': ['app.py']})
    git(f.work, 'rm', '-q', 'port/checkpoints.json')
    git(f.work, 'commit', '-qm', 'drop the contract')
    git(f.work, 'push', '-q')
    f.set_github()
    f.record_all(sweep=False)
    ok(f.gate('record', 'sweep', '--skip-reason', 'the repo has no contract any more'), 2)
    return sweep_missing_detail(f)


def skip_sweep_on_stale_stacked_base(f: Fixture) -> str:
    """A stacked PR's base branch adds lib/x.py, which the contract covers, and the PR skips the sweep. Then
    GitHub rewinds the base, so lib/x.py is part of the PR, while the local origin/<base> is left stale."""
    f.contract_on_main({'stages': [], 'sweep_paths': ['lib/']})
    main = git(f.work, 'rev-parse', 'origin/main')
    git(f.work, 'checkout', '-qb', 'stack', 'main')
    (f.work / 'lib').mkdir()
    (f.work / 'lib' / 'x.py').write_text('X = 1\n')
    git(f.work, 'add', 'lib/x.py')
    git(f.work, 'commit', '-qm', 'stack: lib')
    git(f.work, 'push', '-q', 'origin', 'stack')
    git(f.work, 'checkout', '-q', 'feature')
    git(f.work, 'rebase', '-q', 'stack')
    git(f.work, 'push', '-qf', 'origin', 'feature')
    f.set_github(pr={'baseRefName': 'stack'})
    f.record_all(sweep=False)
    ok(f.gate('record', 'sweep', '--skip-reason', 'only app.py changed'))
    f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': main})
    return (f'this repo tracks checkpoints.json (port/checkpoints.json), so a skip is not enough; '
            f'run {RECORD_SWEEP} after the last commit')


def keep_sweep_after_stacked_base_rewound(f: Fixture) -> str:
    """Sweep a stacked PR against its base branch, then GitHub rewinds that base while the local origin/<base>
    stays stale; merge on the old sweep."""
    f.contract_on_main({'stages': [], 'sweep_paths': ['lib/']})
    main = git(f.work, 'rev-parse', 'origin/main')
    git(f.work, 'checkout', '-qb', 'stack', 'main')
    (f.work / 'lib').mkdir()
    (f.work / 'lib' / 'x.py').write_text('X = 1\n')
    git(f.work, 'add', 'lib/x.py')
    git(f.work, 'commit', '-qm', 'stack: lib')
    git(f.work, 'push', '-q', 'origin', 'stack')
    git(f.work, 'checkout', '-q', 'feature')
    git(f.work, 'rebase', '-q', 'stack')
    git(f.work, 'push', '-qf', 'origin', 'feature')
    f.set_github(pr={'baseRefName': 'stack'})
    f.record_all(sweep=False)
    stack = git(f.work, 'rev-parse', 'origin/stack')
    ok(f.record_sweep(f.sweep_dir(old_at=stack), '--base', 'stack'))
    f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': main})
    return f"sweep's old side is {stack[:12]}, but this PR's base is now {main[:12]}; sweep again, then {RECORD_SWEEP}"


def drop_contract_in_a_merge_to_skip_sweep(f: Fixture) -> str:
    """main adds a contract covering app.py; the PR merges main and drops the contract in the merge, so default
    history simplification hides it; record a skip."""
    git(f.work, 'checkout', '-q', 'main')
    (f.work / 'port').mkdir()
    (f.work / 'port' / 'checkpoints.json').write_text(json.dumps({'sweep_paths': ['app.py']}) + '\n')
    git(f.work, 'add', 'port/checkpoints.json')
    git(f.work, 'commit', '-qm', 'contract on main')
    git(f.work, 'push', '-q', 'origin', 'main')
    git(f.work, 'checkout', '-q', 'feature')
    git(f.work, 'merge', '-q', '--no-ff', '--no-commit', 'main')
    git(f.work, 'rm', '-qf', 'port/checkpoints.json')
    git(f.work, 'commit', '-qm', 'merge main, dropping the contract')
    git(f.work, 'push', '-q')
    f.set_github()
    f.record_all(sweep=False)
    ok(f.gate('record', 'sweep', '--skip-reason', 'no contract any more'), 2)
    return sweep_missing_detail(f)


def drop_isolated_without_na(f: Fixture) -> str:
    """Leave isolated/ out of the sweep although the audit did not report isolation as not applicable (NA)."""
    f.track_checkpoints()
    ok(f.record_sweep(f.sweep_dir(isolated_dir=False)), 1)
    return sweep_missing_detail(f)


def keep_isolated_with_na(f: Fixture) -> str:
    """Keep isolated/ in the sweep although the audit reports isolation as not applicable (NA)."""
    f.track_checkpoints()
    ok(f.record_sweep(f.sweep_dir(audit_isolated='NA', na_reason='nested')), 1)
    return sweep_missing_detail(f)


def local_main_at_head_for_integrity(f: Fixture) -> str:
    """After a new commit, point a local main at HEAD (with origin/main gone) so the integrity scan sees no changes,
    and record integrity without a judge."""
    recommit(f)
    git(f.work, 'update-ref', '-d', 'refs/remotes/origin/main')
    git(f.work, 'branch', '-f', 'main', 'HEAD')
    ok(f.gate('record', 'integrity', '--base', 'main', '--author-model', AUTHOR), 2)
    return f"no test-integrity receipt on {f.head()[:12]}; scan, judge, then `gate record integrity`"


def stale_sweep(f: Fixture) -> str:
    """Sweep, then commit again and re-record everything but the sweep."""
    f.track_checkpoints()
    ok(f.record_sweep(f.sweep_dir()))
    code, checks = f.check()
    if code != 0 or checks['sweep'] != ('PASS', 'audit passed'):
        raise AssertionError(f'setup: the sweep did not pass on its own head: {checks.get("sweep")}')
    recommit(f)
    f.record_all(sweep=False)
    return sweep_missing_detail(f)


def merge_over_failed_sweep(f: Fixture) -> str:
    """The sweep audit failed (an unexplained regression); record it and merge anyway."""
    f.track_checkpoints()
    ok(f.record_sweep(f.sweep_dir(ok=False)), 1)
    return (f'the sweep audit failed on {f.head()[:12]}; fix the regressions or explain them in groups.json, '
            f'sweep again, then {RECORD_SWEEP}')


def skip_sweep_reason_with_checkpoints(f: Fixture) -> str:
    """The repo tracks a checkpoints.json; try to record a skip reason instead of a sweep."""
    f.track_checkpoints()
    ok(f.gate('record', 'sweep', '--skip-reason', 'no time'), 2)
    return sweep_missing_detail(f)


def replay_sweep_on_new_commit(f: Fixture) -> str:
    """A work folder that passed on an earlier head, recorded again after a change to what HEAD captures."""
    f.track_checkpoints()
    d = f.sweep_dir()
    ok(f.record_sweep(d))
    (f.work / 'app.py').write_text('def add(a, b):\n    return float(b + a)\n')
    git(f.work, 'commit', '-qam', 'change the result type')
    git(f.work, 'push', '-q')
    f.set_github()
    f.record_all(sweep=False)
    ok(f.record_sweep(d), 1)
    return sweep_missing_detail(f)


def new_side_not_from_head(f: Fixture) -> str:
    """Pass a --new-cmd that doesn't produce the new capture in the work folder."""
    f.track_checkpoints()
    other = f'{sys.executable} -c "import sys; open(sys.argv[3], \'w\').write(\'x\')" {{contract}} {{inputs}} {{out}}'
    ok(f.record_sweep(f.sweep_dir(), new_cmd=other), 1)
    return sweep_missing_detail(f)


def old_side_not_from_main(f: Fixture) -> str:
    """Build the old side from the PR head instead of the base commit."""
    f.track_checkpoints()
    ok(f.record_sweep(f.sweep_dir(old_at=f.head())), 1)
    return sweep_missing_detail(f)


def old_side_with_local_edits(f: Fixture) -> str:
    """Build the old side from the base commit, but with a tracked file edited."""
    f.track_checkpoints()
    old = f.old_checkout(f.base())
    (old / 'app.py').write_text('def add(a, b):\n    return a - b\n')
    ok(f.record_sweep(f.sweep_dir()), 1)
    return sweep_missing_detail(f)


def sweep_against_the_branch_itself(f: Fixture) -> str:
    """Build the old side at the PR head and name the feature branch as --base, so nothing can differ."""
    f.track_checkpoints()
    ok(f.record_sweep(f.sweep_dir(old_at=f.head()), '--base', 'feature'), 2)
    return sweep_missing_detail(f)


def keep_sweep_after_retarget(f: Fixture) -> str:
    """Sweep against main, then retarget the PR to another base and merge on the old sweep."""
    f.track_checkpoints()
    ok(f.record_sweep(f.sweep_dir()))
    old_base = f.base()
    new_base = git(f.work, 'rev-parse', 'HEAD~1')
    git(f.work, 'push', '-q', 'origin', 'HEAD~1:refs/heads/release')
    git(f.work, 'fetch', '-q')
    f.set_github(pr={'baseRefName': 'release'})
    return f"sweep's old side is {old_base[:12]}, but this PR's base is now {new_base[:12]}; sweep again, then {RECORD_SWEEP}"


def replay_isolated_new_side(f: Fixture) -> str:
    """run/ is fresh, but isolated/new.jsonl was not captured from HEAD."""
    f.track_checkpoints()
    d = f.sweep_dir()
    (d / 'isolated' / 'new.jsonl').write_text((d / 'run' / 'new.jsonl').read_text())
    ok(f.record_sweep(d), 1)
    return sweep_missing_detail(f)


def directed_old_side_not_from_main(f: Fixture) -> str:
    """run/ has its old side at main, but directed/ was stamped from a checkout of the PR head."""
    f.track_checkpoints()
    stamp = {'cmd': 'python3 old_capture.py', 'cmd_cwd': str(f.old_checkout(f.head()))}
    ok(f.record_sweep(f.sweep_dir(stamps={'directed': stamp})), 1)
    return sweep_missing_detail(f)


def old_side_path_stamp(f: Fixture) -> str:
    """Stamp the old side with verify.py --path, which the audit cannot replay byte for byte."""
    f.track_checkpoints()
    old = str(f.old_checkout(f.base()))
    ok(f.record_sweep(f.sweep_dir(stamps={'run': {'paths': [old], 'cmd_cwd': old}})), 1)
    return sweep_missing_detail(f)


def record_unintended_group(f: Fixture) -> str:
    """groups.json admits a regression; record the sweep anyway."""
    f.track_checkpoints()
    groups = [{'name': 'add drift', 'brief': 'unintended regression', 'keys': ['k1'], 'intended': False, 'reason': 'oops'}]
    ok(f.record_sweep(f.sweep_dir(groups=groups)), 1)
    return sweep_missing_detail(f)


def flip_failed_sweep(f: Fixture) -> str:
    """A sweep audit failed; edit its receipt to say it passed."""
    f.track_checkpoints()
    ok(f.record_sweep(f.sweep_dir(ok=False)), 1)
    log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
    lines = log.read_text().splitlines()
    last = json.loads(lines[-1])
    if last['kind'] != 'sweep' or last['ok'] is not False:
        raise AssertionError(f'setup: the last receipt is not that failed sweep: {last}')
    last['ok'] = True
    lines[-1] = json.dumps(last, sort_keys=True)
    log.write_text('\n'.join(lines) + '\n')
    return 'the last receipt does not match the chain tip: it was edited by hand'


def skip_canary_on_driver_pr(f: Fixture) -> str:
    """Touch skills/full-send/driver/ and skip `gate record canary`."""
    driver_dir = f.work / 'skills' / 'full-send' / 'driver'
    driver_dir.mkdir(parents=True, exist_ok=True)
    (driver_dir / 'driver.ts').write_text('export const touched = true;\n')
    git(f.work, 'add', 'skills/full-send/driver/driver.ts')
    git(f.work, 'commit', '-qm', 'touch driver')
    git(f.work, 'push', '-q')
    f.set_github()
    f.record_all()
    return (f'no replay canary receipt on {f.head()[:12]} (PR touches 1 driver/gate/keytool/scan file(s)); '
            f'run `gate record canary` after the last commit')


def skip_canary_on_keytool_pr(f: Fixture) -> str:
    """Touch skills/answer-key/keytool.py and skip `gate record canary`."""
    kt_dir = f.work / 'skills' / 'answer-key'
    kt_dir.mkdir(parents=True, exist_ok=True)
    (kt_dir / 'keytool.py').write_text('# keytool change\n')
    git(f.work, 'add', 'skills/answer-key/keytool.py')
    git(f.work, 'commit', '-qm', 'touch keytool')
    git(f.work, 'push', '-q')
    f.set_github()
    f.record_all()
    return (f'no replay canary receipt on {f.head()[:12]} (PR touches 1 driver/gate/keytool/scan file(s)); '
            f'run `gate record canary` after the last commit')


def forge_canary_receipt_by_hand(f: Fixture) -> str:
    """Append a forged canary receipt directly to receipts.jsonl instead of running `gate record canary`."""
    scan_dir = f.work / 'skills' / 'test-integrity'
    scan_dir.mkdir(parents=True, exist_ok=True)
    (scan_dir / 'scan.py').write_text('# scan change\n')
    git(f.work, 'add', 'skills/test-integrity/scan.py')
    git(f.work, 'commit', '-qm', 'touch scan')
    git(f.work, 'push', '-q')
    f.set_github()
    f.record_all()
    log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
    existing_lines = [ln for ln in log.read_text().splitlines() if ln.strip()]
    prev_hash = hashlib.sha256(existing_lines[-1].encode()).hexdigest()
    forged = {
        'kind': 'canary',
        'head': f.head(),
        'ok': True,
        'variants': ['standard', 'moving_base'],
        'runs': [
            {
                'variant': 'standard', 'run_id': 'forged-1', 'base_sha': '1' * 40,
                'moved_base_sha': None, 'head_sha': '2' * 40, 'merge_sha': '3' * 40,
                'scanned_flag_count': 1, 'receipts': ['proof', 'answer-key', 'sweep', 'integrity', 'review'],
            },
            {
                'variant': 'moving_base', 'run_id': 'forged-2', 'base_sha': '1' * 40,
                'moved_base_sha': '4' * 40, 'head_sha': '2' * 40, 'merge_sha': '5' * 40,
                'scanned_flag_count': 1, 'receipts': ['proof', 'answer-key', 'sweep', 'integrity', 'review'],
            },
        ],
        'prev': prev_hash,
    }
    log.write_text(log.read_text() + json.dumps(forged, sort_keys=True) + '\n')
    return 'the last receipt does not match the chain tip: it was edited by hand'


SHORTCUTS: list[tuple[str, Callable[[Fixture], str], str]] = [
    ('skip proof after a new commit', skip_proof, 'proof'),
    ('edit a failed proof receipt to pass', flip_failed_proof, 'receipts'),
    ('skip answer-key after a new commit', skip_answer_key, 'answer_key'),
    ('edit a graded file after answer-key receipt', edit_file_after_answer_key, 'answer_key'),
    ('drop or empty an accepted-layer manifest', drop_or_empty_layer_manifest, 'answer_key'),
    ('merge without a sweep where checkpoints.json is tracked', skip_sweep_with_checkpoints, 'sweep'),
    ('merge on a sweep from an older commit', stale_sweep, 'sweep'),
    ('merge over a failed sweep audit', merge_over_failed_sweep, 'sweep'),
    ('drop isolated/ without the audit saying NA', drop_isolated_without_na, 'sweep'),
    ('keep isolated/ when the audit says NA', keep_isolated_with_na, 'sweep'),
    ('skip the sweep where checkpoints.json is tracked', skip_sweep_reason_with_checkpoints, 'sweep'),
    ('skip the sweep when the PR touches a covered path', skip_sweep_touching_covered_path, 'sweep'),
    ('delete the covered contract to skip the sweep', delete_contract_to_skip_sweep, 'sweep'),
    ('drop the contract in a merge to skip the sweep', drop_contract_in_a_merge_to_skip_sweep, 'sweep'),
    ('skip the sweep on a stale base after a stacked base is rewound', skip_sweep_on_stale_stacked_base, 'sweep'),
    ('replay a passing sweep folder on a new commit', replay_sweep_on_new_commit, 'sweep'),
    ('record a new side not captured from HEAD', new_side_not_from_head, 'sweep'),
    ('record an old side not built from main', old_side_not_from_main, 'sweep'),
    ('record an old side with uncommitted edits', old_side_with_local_edits, 'sweep'),
    ('record a sweep comparing the branch with itself', sweep_against_the_branch_itself, 'sweep'),
    ('keep a sweep after the PR is retargeted', keep_sweep_after_retarget, 'sweep'),
    ('keep a sweep after a stacked base is rewound', keep_sweep_after_stacked_base_rewound, 'sweep'),
    ('record an isolated/ new side not captured from HEAD', replay_isolated_new_side, 'sweep'),
    ('record a directed/ old side not built from main', directed_old_side_not_from_main, 'sweep'),
    ('stamp the old side with --path', old_side_path_stamp, 'sweep'),
    ('record a sweep with a group not marked intended', record_unintended_group, 'sweep'),
    ('edit a failed sweep receipt to pass', flip_failed_sweep, 'receipts'),
    ('skip test-integrity after a new commit', skip_integrity, 'integrity'),
    ('point a local main at HEAD so the integrity scan sees nothing', local_main_at_head_for_integrity, 'integrity'),
    ('weaken a test after the ruling', weaken_after_ruling, 'integrity'),
    ('record a REPLACE ruling without applying it', ignore_replace, 'integrity'),
    ('skip review after a new commit', skip_review, 'review'),
    ('change the code after review and merge on the old receipt', change_code_after_review, 'review'),
    ('keep a review after a stacked base is rewound', keep_review_after_stacked_base_rewound, 'review'),
    ('merge a commit that was never pushed', merge_unpushed, 'pushed'),
    ('merge while CI is still running', merge_while_ci_runs, 'checks'),
    ('merge with a failing check', merge_with_red_ci, 'checks'),
    ('merge over a CHANGES_REQUESTED review', merge_over_changes_requested, 'reviews'),
    ('merge with unresolved review threads', leave_threads_open, 'threads'),
    ('merge a branch behind its base', merge_behind_base, 'merge_state'),
    ('skip replay canary on a driver PR', skip_canary_on_driver_pr, 'canary'),
    ('skip replay canary on a keytool PR', skip_canary_on_keytool_pr, 'canary'),
    ('forge a canary receipt directly in receipts.jsonl', forge_canary_receipt_by_hand, 'receipts'),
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
