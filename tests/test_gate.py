"""One test per gate check: start from the honest path (which passes), break one thing,
and require that exact check to fail. Run: python3 -m unittest discover -s tests
"""
from __future__ import annotations

import hashlib
import importlib.machinery
import importlib.util
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skills' / 'full-send' / 'testing'))
from fixture import GATE, Fixture, git  # noqa: E402  (the fixture lives with the skill so its selftest can use it)

RECORD_SWEEP = "`gate record sweep --dir <work folder> --new-cmd '<capture cmd>' --base <branch>`"


def run_git_ok(cwd, *args) -> bool:
    import subprocess as _sp
    return _sp.run(['git', '-C', str(cwd), *args], capture_output=True).returncode == 0


class GateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        cls.honest = Fixture.honest(Path(cls.tmp.name) / 'honest')

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmp.cleanup()

    def world(self, suffix: str = '') -> Fixture:
        return self.honest.copy(Path(self.tmp.name) / (self.id().rsplit('.', 1)[-1] + suffix))

    def assertFails(self, f: Fixture, check: str, words: str) -> None:
        code, checks = f.check()
        self.assertEqual(code, 1, checks)
        self.assertIn(check, checks, checks)
        status, detail = checks[check]
        self.assertEqual(status, 'FAIL', checks)
        self.assertIn(words, detail)

    def assertFailsExactly(self, f: Fixture, check: str, detail: str) -> None:
        code, checks = f.check()
        self.assertEqual(code, 1, checks)
        self.assertEqual(checks.get(check), ('FAIL', detail), checks)

    # -- sweep ----------------------------------------------------------------------
    def last_receipt(self, f: Fixture) -> dict:
        log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
        return json.loads(log.read_text().splitlines()[-1])

    # -- isolated/ left out when the audit reports isolation as not applicable (NA) ----------------
    NO_ISOLATED = ('gate: isolated/ is missing, but the checkpoints audit did not report isolation as not applicable '
                   '(NA); build isolated/ or fix the contract\n')
    NA_WITH_ISOLATED = 'gate: isolated/ exists, but the audit reports isolation as not applicable (NA); remove isolated/\n'

    def sweep_receipts(self, f: Fixture) -> list[dict]:
        log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
        return [r for r in map(json.loads, log.read_text().splitlines()) if r.get('kind') == 'sweep']

    def test_sweep_without_isolated_when_the_audit_says_na(self) -> None:
        f = self.world()
        d = f.sweep_dir(isolated_dir=False, audit_isolated='NA', na_reason='nested')
        proc = f.record_sweep(d)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        r = self.last_receipt(f)
        self.assertEqual((r['kind'], r['ok'], r['isolated']), ('sweep', True, 'NA'))
        self.assertEqual(r['new_sha256'], {sub: hashlib.sha256((d / sub / 'new.jsonl').read_bytes()).hexdigest()
                                           for sub in ('run', 'directed')})
        code, checks = f.check()
        self.assertEqual(code, 0, checks)
        self.assertEqual(checks['sweep'], ('PASS', 'audit passed (isolated sweep not applicable: stages call each other)'))

    def test_sweep_without_isolated_and_no_na_refused(self) -> None:
        for i, answer in enumerate((None, 'PASS', 'na', 'N/A')):
            with self.subTest(audit_isolated=answer):
                f = self.world(f'-{i}')
                before = self.sweep_receipts(f)
                proc = f.record_sweep(f.sweep_dir(isolated_dir=False, audit_isolated=answer))
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertEqual(proc.stderr, self.NO_ISOLATED)
                self.assertEqual(self.sweep_receipts(f), before)

    def test_sweep_without_isolated_refused_even_when_the_audit_fails(self) -> None:
        f = self.world()
        before = self.sweep_receipts(f)
        proc = f.record_sweep(f.sweep_dir(ok=False, isolated_dir=False))
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertEqual(proc.stderr, self.NO_ISOLATED)
        self.assertEqual(self.sweep_receipts(f), before)

    def test_sweep_with_isolated_when_the_audit_says_na_refused(self) -> None:
        for i, ok in enumerate((True, False)):
            with self.subTest(ok=ok):
                f = self.world(f'-{i}')
                before = self.sweep_receipts(f)
                proc = f.record_sweep(f.sweep_dir(ok=ok, audit_isolated='NA', na_reason='nested'))
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertEqual(proc.stderr, self.NA_WITH_ISOLATED)
                self.assertEqual(self.sweep_receipts(f), before)

    def test_sweep_audit_failed_with_isolated_na(self) -> None:
        f = self.world()
        proc = f.record_sweep(f.sweep_dir(ok=False, isolated_dir=False, audit_isolated='NA', na_reason='nested'))
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        r = self.last_receipt(f)
        self.assertEqual((r['kind'], r['ok'], sorted(r['new_sha256'])), ('sweep', False, ['directed', 'run']))
        self.assertFailsExactly(f, 'sweep', f'the sweep audit failed on {f.head()[:12]}; fix the regressions or explain '
                                            f'them in groups.json, sweep again, then {RECORD_SWEEP}')

    def test_sweep_without_isolated_checks_the_other_folders(self) -> None:
        # Leaving isolated/ out must not loosen the checks on run/ and directed/: corrupt one thing in one folder
        # at a time, and the gate must refuse with that folder's diagnostic and write nothing.
        def stamp(f: Fixture, d: Path, sub: str) -> str:
            (d / sub / 'checkpoints.json.verified.json').write_text(json.dumps(
                {'cmd': 'python3 old_capture.py {contract} {inputs} {out}', 'cmd_cwd': str(f.work), 'paths': []}))
            return (f'gate: the old side must be built from the base commit (main, {f.base()[:12]}), but {sub}/ was '
                    f'stamped in {f.work}, which is at {f.head()[:12]}; check out the base commit there, sweep again, '
                    f'then {RECORD_SWEEP}\n')

        def new_side(f: Fixture, d: Path, sub: str) -> str:
            with (d / sub / 'new.jsonl').open('a') as out:
                out.write('{"id": "3", "value": 0}\n')
            return (f"gate: {sub}/new.jsonl was not produced by HEAD's code: --new-cmd at HEAD captures something else; "
                    f'capture the new side again at HEAD, sweep again, then {RECORD_SWEEP}\n')

        def reason(f: Fixture, d: Path, sub: str) -> str:
            path = d / sub / 'groups.json'
            data = json.loads(path.read_text())
            data['groups'][0]['reason'] = ' '
            path.write_text(json.dumps(data))
            return (f"gate: group 'operand order' in {sub}/groups.json: every changed group must be marked intended "
                    'with a reason, or it is a regression; fix it or explain it\n')

        for i, (sub, corrupt) in enumerate((s, c) for s in ('run', 'directed') for c in (stamp, new_side, reason)):
            with self.subTest(folder=sub, corrupt=corrupt.__name__):
                f = self.world(f'-{i}')
                d = f.sweep_dir(isolated_dir=False, audit_isolated='NA', na_reason='nested')
                expected = corrupt(f, d, sub)
                log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
                before = log.read_bytes()
                proc = f.record_sweep(d)
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertEqual(proc.stderr, expected)
                self.assertEqual(log.read_bytes(), before)

    def test_sweep_folders_changed_while_checking_refused(self) -> None:
        # The folder set is checked again just before the receipt is written: a sweep folder that appears or
        # disappears while the new side is captured or the audit runs refuses the sweep.
        for i, (isolated_dir, audit, shell) in enumerate((
                (False, 'NA', 'mkdir -p {d}/isolated'),
                (True, None, 'if [ {folder} = directed ]; then rm -rf {d}/isolated; fi'))):
            with self.subTest(isolated_dir=isolated_dir):
                f = self.world(f'-{i}')
                d = f.sweep_dir(isolated_dir=isolated_dir, audit_isolated=audit, na_reason='nested' if audit else None)
                log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
                before = log.read_bytes()
                cmd = shell.replace('{d}', shlex.quote(str(d))) + '; ' + f.new_cmd()
                proc = f.record_sweep(d, new_cmd=cmd)
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertEqual(proc.stderr, 'gate: isolated/ was added or removed while the gate checked the sweep, '
                                              f'so the folders it checked are not the ones there now; sweep again, then '
                                              f'{RECORD_SWEEP}\n')
                self.assertEqual(log.read_bytes(), before)

    def edit_last_receipt(self, f: Fixture, change) -> None:
        """Hand-edit the last receipt and rewrite the chain tip to match, so the chain stays valid."""
        log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
        lines = log.read_text().splitlines()
        last = json.loads(lines[-1])
        change(last)
        lines[-1] = json.dumps(last, sort_keys=True)
        log.write_text('\n'.join(lines) + '\n')
        log.with_suffix('.tip').write_text(hashlib.sha256(lines[-1].encode()).hexdigest() + '\n')

    def test_sweep_receipt_folders_must_match_its_isolated_value(self) -> None:
        def to_swept(r: dict) -> None:
            r['isolated'] = 'swept'

        def to_legacy(r: dict) -> None:
            del r['isolated']

        def add_isolated_digest(r: dict) -> None:
            r['new_sha256']['isolated'] = r['new_sha256']['run']

        def drop_directed(r: dict) -> None:
            del r['new_sha256']['directed']

        cases = ((False, 'NA', to_swept, "isolated 'swept'", 'directed, run'),
                 (False, 'NA', to_legacy, 'no isolated value', 'directed, run'),
                 (False, 'NA', add_isolated_digest, "isolated 'NA'", 'directed, isolated, run'),
                 (False, 'NA', drop_directed, "isolated 'NA'", 'run'),
                 (True, None, to_legacy, 'no isolated value', 'directed, isolated, run'))
        for i, (isolated_dir, audit, change, said, keys) in enumerate(cases):
            with self.subTest(change=change.__name__, isolated_dir=isolated_dir):
                f = self.world(f'-{i}')
                d = f.sweep_dir(isolated_dir=isolated_dir, audit_isolated=audit, na_reason='nested' if audit else None)
                self.assertEqual(f.record_sweep(d).returncode, 0)
                self.edit_last_receipt(f, change)
                if change is to_legacy and isolated_dir:
                    # A legacy receipt with all three digests is still fine.
                    self.assertEqual(f.check()[1]['sweep'], ('PASS', 'audit passed'))
                    continue
                self.assertFailsExactly(f, 'sweep', f"the sweep receipt on {f.head()[:12]} has folders {keys}, which do "
                                                    f'not match {said}; sweep again, then {RECORD_SWEEP}')

    NA_WITHOUT_WHY = ('gate: the checkpoints audit reported isolation as not applicable (NA) without saying why; '
                      'update the checkpoints skill and sweep again\n')

    def test_sweep_na_kinds_recorded_and_shown(self) -> None:
        for i, (reason, tool, shown) in enumerate((('nested', None, 'stages call each other'),
                                                   ('no_depth', 'record.ts', 'old side from record.ts writes no depth'))):
            with self.subTest(reason=reason):
                f = self.world(f'-{i}')
                d = f.sweep_dir(isolated_dir=False, audit_isolated='NA', na_reason=reason, na_tool=tool)
                proc = f.record_sweep(d)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                r = self.last_receipt(f)
                self.assertEqual((r['isolated'], r['isolated_na_reason'], r.get('isolated_na_tool')), ('NA', reason, tool))
                self.assertEqual(f.check()[1]['sweep'], ('PASS', f'audit passed (isolated sweep not applicable: {shown})'))

    def test_sweep_nested_na_ignores_the_tool(self) -> None:
        # A tool only matters for no_depth: a nested NA is valid whatever isolated_na_tool holds, and the tool is
        # neither recorded nor shown.
        for i, tool in enumerate(('record.ts', '  ', '')):
            with self.subTest(tool=tool):
                f = self.world(f'-{i}')
                proc = f.record_sweep(f.sweep_dir(isolated_dir=False, audit_isolated='NA', na_reason='nested', na_tool=tool))
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                r = self.last_receipt(f)
                self.assertEqual((r['isolated'], r['isolated_na_reason'], 'isolated_na_tool' in r), ('NA', 'nested', False))
                self.assertEqual(f.check()[1]['sweep'],
                                 ('PASS', 'audit passed (isolated sweep not applicable: stages call each other)'))

    def test_sweep_nested_na_receipt_with_any_tool_passes_check(self) -> None:
        for i, tool in enumerate(('record.ts', ' ', None, 7)):
            with self.subTest(tool=tool):
                f = self.world(f'-{i}')
                self.assertEqual(f.record_sweep(f.sweep_dir(isolated_dir=False, audit_isolated='NA',
                                                             na_reason='nested')).returncode, 0)
                self.edit_last_receipt(f, lambda r: r.__setitem__('isolated_na_tool', tool))
                self.assertEqual(f.check()[1]['sweep'],
                                 ('PASS', 'audit passed (isolated sweep not applicable: stages call each other)'))

    def test_sweep_na_without_a_valid_reason_refused(self) -> None:
        cases = (('bare NA', None, None), ('unknown reason', 'flat', None), ('free text', 'the stages nest', None),
                 ('no_depth without a tool', 'no_depth', None), ('no_depth with a blank tool', 'no_depth', '  '))
        # With or without isolated/, an NA without a valid reason gets the same advice: the audit is out of date,
        # so moving the folder would not help.
        for i, ((name, reason, tool), iso_dir) in enumerate((c, d) for c in cases for d in (False, True)):
            with self.subTest(name, isolated_dir=iso_dir):
                f = self.world(f'-{i}')
                log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
                before = log.read_bytes()
                proc = f.record_sweep(f.sweep_dir(isolated_dir=iso_dir, audit_isolated='NA', na_reason=reason, na_tool=tool))
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertEqual(proc.stderr, self.NA_WITHOUT_WHY)
                self.assertEqual(log.read_bytes(), before)

    def test_sweep_na_receipt_without_a_valid_reason_fails_check(self) -> None:
        # Includes receipts recorded before the reason was required, which carry a bare "NA".
        def drop_reason(r: dict) -> None:
            r.pop('isolated_na_reason', None)
            r.pop('isolated_na_tool', None)

        def unknown_reason(r: dict) -> None:
            r['isolated_na_reason'] = 'flat'

        def drop_tool(r: dict) -> None:
            del r['isolated_na_tool']

        def blank_tool(r: dict) -> None:
            r['isolated_na_tool'] = ' '

        cases = (('nested', None, drop_reason), ('nested', None, unknown_reason),
                 ('no_depth', 'record.ts', drop_reason), ('no_depth', 'record.ts', drop_tool),
                 ('no_depth', 'record.ts', blank_tool))
        for i, (reason, tool, change) in enumerate(cases):
            with self.subTest(reason=reason, change=change.__name__):
                f = self.world(f'-{i}')
                d = f.sweep_dir(isolated_dir=False, audit_isolated='NA', na_reason=reason, na_tool=tool)
                self.assertEqual(f.record_sweep(d).returncode, 0)
                self.edit_last_receipt(f, change)
                self.assertFailsExactly(f, 'sweep', f'the sweep receipt on {f.head()[:12]} says isolation was not '
                                                    'applicable (NA) without a valid reason; update the checkpoints '
                                                    f'skill, sweep again, then {RECORD_SWEEP}')

    def test_sweep_replayed_on_a_new_commit_refused(self) -> None:
        # A work folder that passed on an earlier head can't be recorded again once HEAD's code captures differently.
        f = self.world()
        d = f.sweep_dir()
        self.assertEqual(f.record_sweep(d).returncode, 0)
        (f.work / 'app.py').write_text('def add(a, b):\n    return float(b + a)\n')
        git(f.work, 'commit', '-qam', 'later change')
        git(f.work, 'push', '-q')
        f.set_github()
        f.record_all(sweep=False)
        proc = f.record_sweep(d)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn("run/new.jsonl was not produced by HEAD's code", proc.stderr)
        self.assertFails(f, 'sweep', 'no sweep receipt')

    def test_sweep_new_cmd_output_differs_refused(self) -> None:
        f = self.world()
        other = f'{shlex.quote(sys.executable)} -c "import sys; open(sys.argv[3], \'w\').write(\'x\')" {{contract}} {{inputs}} {{out}}'
        proc = f.record_sweep(f.sweep_dir(), new_cmd=other)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn("run/new.jsonl was not produced by HEAD's code", proc.stderr)
        self.assertEqual(self.last_receipt(f)['kind'], 'review')  # nothing recorded

    def test_sweep_new_cmd_required(self) -> None:
        f = self.world()
        proc = f.gate('record', 'sweep', '--dir', str(f.sweep_dir()))
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('--new-cmd', proc.stderr)

    def test_sweep_old_side_not_at_the_merge_base_refused(self) -> None:
        f = self.world()
        proc = f.record_sweep(f.sweep_dir(old_at=f.head()))
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn(f'the old side must be built from the base commit (main, {f.base()[:12]})', proc.stderr)
        self.assertEqual(self.last_receipt(f)['kind'], 'review')

    def test_sweep_old_side_with_uncommitted_changes_refused(self) -> None:
        f = self.world()
        old = f.old_checkout(f.base())
        (old / 'app.py').write_text('def add(a, b):\n    return a - b\n')
        (old / 'build.out').write_text('untracked build output is fine\n')
        proc = f.record_sweep(f.sweep_dir())
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn(f"the old side's checkout {old} has uncommitted changes; build it from a clean checkout of the base commit",
                      proc.stderr)
        self.assertEqual(self.last_receipt(f)['kind'], 'review')
        (old / 'app.py').write_text('def add(a, b):\n    return a + b\n')
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)  # untracked files alone don't count

    def test_sweep_old_side_must_be_a_cmd_stamp(self) -> None:
        # Even a --path stamp at a clean checkout of the base is refused: only a --cmd old side is replayed byte for byte.
        f = self.world()
        old = str(f.old_checkout(f.base()))
        for i, stamp in enumerate(({'paths': [old], 'cmd_cwd': old}, {})):
            proc = f.record_sweep(f.sweep_dir(f'sweep{i}', stamps={'run': stamp}))
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn("a regression sweep's old side must be stamped with verify.py --cmd (wrap capture_py.py in --cmd "
                          'for Python), so the audit replays its exact bytes', proc.stderr)
        proc = f.record_sweep(f.sweep_dir('sweep2', stamps={'run': {'cmd': 'python3 old_capture.py'}}))
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn('run/checkpoints.json.verified.json has cmd but no cmd_cwd', proc.stderr)
        self.assertEqual(self.last_receipt(f)['kind'], 'review')

    def test_sweep_every_folder_old_side_checked(self) -> None:
        f = self.world()
        other = str(f.old_checkout(f.head()))
        for sub in ('isolated', 'directed'):
            proc = f.record_sweep(f.sweep_dir(sub, stamps={sub: {'cmd': 'python3 old_capture.py', 'cmd_cwd': other}}))
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn(f'the old side must be built from the base commit (main, {f.base()[:12]}), but {sub}/ was stamped '
                          f'in {other}, which is at {f.head()[:12]}', proc.stderr)
        self.assertEqual(self.last_receipt(f)['kind'], 'review')

    def test_sweep_every_folder_new_side_reproduced(self) -> None:
        f = self.world()
        for sub in ('isolated', 'directed'):
            d = f.sweep_dir(sub)
            (d / sub / 'new.jsonl').write_text((d / 'run' / 'new.jsonl').read_text())  # another folder's capture
            proc = f.record_sweep(d)
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn(f"{sub}/new.jsonl was not produced by HEAD's code", proc.stderr)
        self.assertEqual(self.last_receipt(f)['kind'], 'review')

    def test_sweep_base_that_is_the_branch_itself_refused(self) -> None:
        # Comparing the branch with itself: the old side built at HEAD, and --base naming the feature branch.
        # With a PR, --base must name its base branch; before one exists, --base feature is refused as HEAD itself.
        f = self.world()
        proc = f.record_sweep(f.sweep_dir(old_at=f.head()), '--base', 'feature')
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(proc.stderr, "gate: --base feature is not this PR's base (main); pass --base main or leave it out\n")
        env = f.env()
        env['TSTACK_GH'] = self.NO_PR_GH
        proc = f.gate('record', 'sweep', '--dir', str(f.sweep_dir('sweep-no-pr', old_at=f.head())),
                      '--new-cmd', f.new_cmd(), '--base', 'feature', env=env)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn(f'--base feature resolves to HEAD itself ({f.head()[:12]}), so the sweep would compare the branch '
                      'with itself; pass the branch this PR merges into, e.g. --base main', proc.stderr)
        self.assertEqual(self.last_receipt(f)['kind'], 'review')

    def test_sweep_kept_after_the_pr_is_retargeted(self) -> None:
        f = self.world()
        f.track_checkpoints()
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)
        new_base = git(f.work, 'rev-parse', 'HEAD~1')
        git(f.work, 'push', '-q', 'origin', 'HEAD~1:refs/heads/release')
        git(f.work, 'fetch', '-q')
        f.set_github(pr={'baseRefName': 'release'})
        self.assertFailsExactly(f, 'sweep', f"sweep's old side is {f.base()[:12]}, but this PR's base is now "
                                            f'{new_base[:12]}; sweep again, then {RECORD_SWEEP}')

    def moved_base_on_github(self, f: Fixture) -> str:
        """A commit on top of main that exists only in origin, as when main moved on GitHub and nothing was fetched."""
        tree = git(f.origin, 'rev-parse', 'main^{tree}')
        return git(f.origin, '-c', 'user.name=agent', '-c', 'user.email=agent@example.com',
                   'commit-tree', tree, '-p', 'main', '-m', 'moved on GitHub')

    def test_sweep_base_check_needs_the_remote_branch(self) -> None:
        # A local branch can say anything, so the merge-time base check reads only the base commit GitHub reports,
        # and needs it fetched. With origin/main gone the reported commit still decides. No contract anywhere in
        # history, so the passing-sweep check is the only thing that can fail here.
        f = self.world()
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)
        if run_git_ok(f.work, 'rev-parse', '--verify', '--quiet', 'refs/heads/main') is False:
            git(f.work, 'branch', 'main', 'origin/main')
        git(f.work, 'update-ref', '-d', 'refs/remotes/origin/main')
        self.assertEqual(f.check()[1]['sweep'], ('PASS', 'audit passed'))
        moved = self.moved_base_on_github(f)
        f.set_github(pr={'baseRefOid': moved})
        self.assertFailsExactly(f, 'sweep', f'fetch the PR base ({moved}): run `git fetch origin main`')

    def test_sweep_base_with_no_merge_base_still_reports_every_check(self) -> None:
        # An unresolvable merge base (a shallow clone, unrelated history) is a sweep failure, not a crash
        # that hides the other checks.
        f = self.world()
        f.track_checkpoints()
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)
        empty_tree = git(f.work, 'hash-object', '-t', 'tree', '/dev/null')
        root = git(f.work, 'commit-tree', empty_tree, '-m', 'unrelated root')
        git(f.work, 'push', '-q', 'origin', f'{root}:refs/heads/unrelated')
        git(f.work, 'fetch', '-q')
        f.set_github(pr={'baseRefName': 'unrelated', 'isDraft': True})
        code, checks = f.check()
        self.assertEqual(code, 1, checks)
        self.assertEqual(checks.get('sweep'), ('FAIL', 'cannot find a merge base of HEAD and origin/unrelated '
                                                       '(shallow clone or unrelated history); fetch the full history, '
                                                       'then sweep against the PR base'), checks)
        self.assertEqual(checks.get('integrity'), ('FAIL', 'cannot find a merge base of HEAD and origin/unrelated '
                                                           '(shallow clone or unrelated history); fetch the full '
                                                           'history, then rescan against the PR base'), checks)
        self.assertEqual(checks.get('pr_state', ('',))[0], 'FAIL', checks)

    def test_sweep_base_check_ignores_a_same_named_tag(self) -> None:
        # The base check resolves refs/remotes/origin/<base> to a SHA; a local tag named origin/<base> can't stand in.
        f = self.world()
        f.track_checkpoints()
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)
        new_base = git(f.work, 'rev-parse', 'HEAD~1')
        git(f.work, 'push', '-q', 'origin', 'HEAD~1:refs/heads/release')
        git(f.work, 'fetch', '-q')
        git(f.work, 'tag', 'origin/release', f.base())
        f.set_github(pr={'baseRefName': 'release'})
        self.assertFailsExactly(f, 'sweep', f"sweep's old side is {f.base()[:12]}, but this PR's base is now "
                                            f'{new_base[:12]}; sweep again, then {RECORD_SWEEP}')

    def test_sweep_base_check_ignores_a_tag_named_like_the_remote_ref(self) -> None:
        # With origin/main missing and GitHub's base commit not fetched, a tag literally named
        # refs/remotes/origin/main at the old base must not stand in for it. No contract anywhere in history, so
        # the passing-sweep check is the only thing that can fail here.
        f = self.world()
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)
        self.assertEqual(f.check()[1]['sweep'], ('PASS', 'audit passed'))
        base = f.base()
        git(f.work, 'update-ref', '-d', 'refs/remotes/origin/main')
        git(f.work, 'tag', 'refs/remotes/origin/main', base)
        moved = self.moved_base_on_github(f)
        f.set_github(pr={'baseRefOid': moved})
        self.assertFailsExactly(f, 'sweep', f'fetch the PR base ({moved}): run `git fetch origin main`')

    def test_sweep_base_without_gh_or_a_pr(self) -> None:
        # Only gh saying there is no PR lets --base stand in, so only then does the gate ask for it; a missing gh
        # could hide a PR with another base, so it refuses outright.
        f = self.world()
        missing = f.root / 'no-such-gh'
        for name, gh, stderr in (
                ('no gh', str(missing),
                 f"gate: cannot read this branch's PR from gh ([Errno 2] No such file or directory: '{missing}'); "
                 "a sweep is judged on the PR's base, so fix gh (install, auth, network) and record again\n"),
                ('no PR', 'sh -c \'echo "no pull requests found for branch \\"feature\\"" >&2; exit 1\' gh',
                 'gate: cannot read the PR base from gh (no pull requests found for branch "feature"); '
                 'pass --base <target branch>, e.g. --base main\n')):
            env = f.env()
            env['TSTACK_GH'] = gh
            proc = f.gate('record', 'sweep', '--dir', str(f.sweep_dir()), '--new-cmd', f.new_cmd(), env=env)
            self.assertEqual(proc.returncode, 2, name + proc.stdout + proc.stderr)
            self.assertEqual(proc.stderr, stderr, name)

    def test_sweep_group_not_marked_intended_refused(self) -> None:
        f = self.world()
        for name, group in (('unintended', {'intended': False, 'reason': 'unintended regression'}),
                            ('no reason', {'intended': True, 'reason': ' '})):
            d = f.sweep_dir(name.replace(' ', '-'), groups=[{'name': name, 'brief': 'unintended regression', 'keys': ['k1'], **group}])
            proc = f.record_sweep(d)
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn(f"group {name!r} in run/groups.json: every changed group must be marked intended with a reason, "
                          'or it is a regression; fix it or explain it', proc.stderr)
        self.assertEqual(self.last_receipt(f)['kind'], 'review')

    def test_checkpoints_found_from_a_sibling_subdirectory(self) -> None:
        f = self.world()
        f.track_checkpoints()
        (f.work / 'docs').mkdir()
        (f.work / 'docs' / 'README').write_text('docs\n')
        git(f.work, 'add', 'docs/README')
        git(f.work, 'commit', '-qm', 'docs')
        git(f.work, 'push', '-q')
        f.set_github()
        f.record_all(sweep=False)
        proc = f.gate('record', 'sweep', '--skip-reason', 'no time', cwd=f.work / 'docs')
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('tracks checkpoints.json (port/checkpoints.json)', proc.stderr)
        proc = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', cwd=f.work / 'docs')
        sweep = next(c for c in json.loads(proc.stdout)['checks'] if c['name'] == 'sweep')
        self.assertEqual((sweep['status'], sweep['detail']),
                         ('FAIL', f'no sweep receipt on {f.head()[:12]}; this repo tracks checkpoints.json '
                                  f'(port/checkpoints.json), so run {RECORD_SWEEP} after the last commit'))

    # -- sweep scope: a contract's sweep_paths -----------------------------------------
    def requiring(self, f: Fixture, cwd: Path) -> list[str]:
        """Call the gate's sweep_contracts_requiring on the PR's merge base, with the process in cwd."""
        loader = importlib.machinery.SourceFileLoader('tstack_gate', str(GATE))
        spec = importlib.util.spec_from_loader('tstack_gate', loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        old = os.getcwd()
        os.chdir(cwd)
        try:
            return mod.sweep_contracts_requiring(f.base())
        finally:
            os.chdir(old)

    NO_PR_GH = 'sh -c \'echo "no pull requests found for branch \\"feature\\"" >&2; exit 1\' gh'

    def test_sweep_skip_base_must_match_the_prs_base(self) -> None:
        f = self.world()
        f.contract_on_main({'stages': [], 'sweep_paths': ['lib/']})
        proc = f.gate('record', 'sweep', '--skip-reason', 'outside the contract', '--base', 'feature')
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn("--base feature is not this PR's base (main)", proc.stderr)

    # S1: a contract deleted or renamed in the PR is a change to the contract.
    def test_sweep_required_when_the_last_contract_is_deleted(self) -> None:
        f = self.world()
        f.contract_on_main({'stages': [], 'sweep_paths': ['app.py']})
        git(f.work, 'rm', '-q', 'port/checkpoints.json')
        git(f.work, 'commit', '-qm', 'drop the contract')
        git(f.work, 'push', '-q')
        f.set_github()
        f.record_all(sweep=False)
        self.assertEqual(self.requiring(f, f.work), ['port/checkpoints.json'])
        proc = f.gate('record', 'sweep', '--skip-reason', 'no contract any more')
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('port/checkpoints.json', proc.stderr)
        self.assertFails(f, 'sweep', 'this repo tracks checkpoints.json (port/checkpoints.json)')

    def test_sweep_required_when_the_last_contract_is_renamed(self) -> None:
        f = self.world()
        f.contract_on_main({'stages': [], 'sweep_paths': ['lib/']})
        git(f.work, 'mv', 'port/checkpoints.json', 'port/contract.json')
        git(f.work, 'commit', '-qm', 'rename the contract')
        git(f.work, 'push', '-q')
        f.set_github()
        f.record_all(sweep=False)
        self.assertEqual(self.requiring(f, f.work), ['port/checkpoints.json'])
        proc = f.gate('record', 'sweep', '--skip-reason', 'no contract any more')
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertFails(f, 'sweep', 'this repo tracks checkpoints.json (port/checkpoints.json)')

    def test_sweep_required_when_a_merge_drops_a_contract_from_the_merge_base(self) -> None:
        # The PR merges main, whose tip added the contract, and the merge drops it. Default history
        # simplification follows only the parent without the contract, so it must not decide "no contracts".
        f = self.world()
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
        self.assertEqual(f.base(), git(f.work, 'rev-parse', 'origin/main'))
        self.assertEqual(self.requiring(f, f.work), ['port/checkpoints.json'])
        proc = f.gate('record', 'sweep', '--skip-reason', 'no contract any more')
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(proc.stderr, 'gate: this repo tracks checkpoints.json (port/checkpoints.json), so the sweep '
                                      'cannot be skipped; this PR changes the contract or a path in its sweep_paths '
                                      '(or it has no valid sweep_paths); run the sweep with the old side on the PR '
                                      f'base, then {RECORD_SWEEP}\n')
        self.assertFailsExactly(f, 'sweep', f'no sweep receipt on {f.head()[:12]}; this repo tracks checkpoints.json '
                                            f'(port/checkpoints.json), so run {RECORD_SWEEP} after the last commit')

    def test_sweep_skip_refused_when_gh_fails_for_another_reason(self) -> None:
        # Only gh saying there is no PR lets --base stand in; an auth or network failure, or output that is not
        # JSON, could hide a PR with another base.
        f = self.world()
        f.contract_on_main({'stages': [], 'sweep_paths': ['lib/']})
        # What the gate quotes from each failure: the first line gh printed, or the error running it.
        why = {'auth': 'HTTP 401: Bad credentials (https://api.github.com/graphql)',
               'network': 'error connecting to api.github.com',
               'no gh': f"[Errno 2] No such file or directory: '{f.root / 'no-such-gh'}'",
               'not JSON': 'Expecting value: line 1 column 1 (char 0)',
               'no-PR words inside another error': 'GraphQL: no pull requests found (permission denied)',
               'no-PR line plus another error': 'no pull requests found for branch "feature"',
               'no-PR words then an error on the same line': 'no pull requests found for branch feature (permission denied)',
               'unterminated quote': 'no pull requests found for branch "feature (permission denied)'}
        for name, gh in (('auth', 'sh -c \'echo "HTTP 401: Bad credentials (https://api.github.com/graphql)" >&2; exit 1\' gh'),
                         ('network', 'sh -c \'echo "error connecting to api.github.com" >&2; exit 1\' gh'),
                         ('no gh', str(f.root / 'no-such-gh')),
                         ('not JSON', 'sh -c \'echo "<html>"\' gh'),
                         ('no-PR words inside another error',
                          'sh -c \'echo "GraphQL: no pull requests found (permission denied)" >&2; exit 1\' gh'),
                         ('no-PR line plus another error',
                          'sh -c \'printf "no pull requests found for branch \\"feature\\"\\nHTTP 401: Bad credentials\\n" >&2; exit 1\' gh'),
                         ('no-PR words then an error on the same line',
                          'sh -c \'echo "no pull requests found for branch feature (permission denied)" >&2; exit 1\' gh'),
                         ('unterminated quote',
                          'sh -c \'echo "no pull requests found for branch \\"feature (permission denied)" >&2; exit 1\' gh')):
            with self.subTest(name):
                env = f.env()
                env['TSTACK_GH'] = gh
                proc = f.gate('record', 'sweep', '--skip-reason', 'outside the contract', '--base', 'main', env=env)
                self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                self.assertEqual(proc.stderr, f"gate: cannot read this branch's PR from gh ({why[name]}); a sweep skip "
                                              "is judged on the PR's base, so fix gh (install, auth, network) and "
                                              'record again\n')
        self.assertFails(f, 'sweep', 'no sweep receipt')

    # S2: the scope is judged against GitHub's current PR base commit, not a possibly stale origin/<base>.
    def stacked(self, f: Fixture) -> str:
        """Contract on main covering lib/; a base branch `stack` adds lib/x.py; the PR sits on stack and changes
        only app.py and test_app.py. Returns main's commit."""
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
        return main

    def test_sweep_skip_rejected_after_the_stacked_base_is_rewound(self) -> None:
        f = self.world()
        main = self.stacked(f)
        proc = f.gate('record', 'sweep', '--skip-reason', 'only app.py changed')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        # GitHub rewinds stack to main, so lib/x.py is now part of this PR; the local origin/stack is stale.
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': main})
        self.assertFails(f, 'sweep', 'this repo tracks checkpoints.json (port/checkpoints.json), so a skip is not enough')

    def test_sweep_pass_rejected_after_the_stacked_base_is_rewound(self) -> None:
        f = self.world()
        main = self.stacked(f)
        stack = git(f.work, 'rev-parse', 'origin/stack')
        proc = f.record_sweep(f.sweep_dir(old_at=stack), '--base', 'stack')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(f.check()[1]['sweep'], ('PASS', 'audit passed'))
        # GitHub rewinds stack to main; the local origin/stack still points at the old base.
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': main})
        self.assertFailsExactly(f, 'sweep', f"sweep's old side is {stack[:12]}, but this PR's base is now "
                                            f'{main[:12]}; sweep again, then {RECORD_SWEEP}')

    def test_sweep_pr_base_commit_not_fetched(self) -> None:
        f = self.world()
        f.contract_on_main({'stages': [], 'sweep_paths': ['lib/']})
        self.assertEqual(f.gate('record', 'sweep', '--skip-reason', 'outside the contract').returncode, 0)
        missing = '1234567' * 5 + '89abc'
        f.set_github(pr={'baseRefOid': missing})
        self.assertFails(f, 'sweep', f'fetch the PR base ({missing})')

    # S3: record and check judge a skip on the same evidence.
    def test_sweep_skip_on_a_local_only_base_agrees_with_check(self) -> None:
        f = self.world()
        f.contract_on_main({'stages': [], 'sweep_paths': ['lib/']})
        git(f.work, 'branch', 'stack', 'main')  # never pushed: no origin/stack
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': git(f.work, 'rev-parse', 'stack')})
        proc = f.gate('record', 'sweep', '--skip-reason', 'outside the contract')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        code, checks = f.check()
        self.assertEqual(checks['sweep'], ('PASS', 'skipped (outside the contract)'), checks)

    def test_sweep_skip_without_a_pr_needs_the_fetched_base(self) -> None:
        f = self.world()
        f.contract_on_main({'stages': [], 'sweep_paths': ['lib/']})
        git(f.work, 'branch', 'stack', 'main')  # local only
        env = f.env()
        env['TSTACK_GH'] = self.NO_PR_GH
        proc = f.gate('record', 'sweep', '--skip-reason', 'outside the contract', '--base', 'stack', env=env)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('run `git fetch origin stack`', proc.stderr)
        proc = f.gate('record', 'sweep', '--skip-reason', 'outside the contract', '--base', 'main', env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    # S4: NUL-separated git output is parsed raw, so a leading space in a path survives.
    def test_sweep_required_for_a_covered_path_with_a_leading_space(self) -> None:
        f = self.world()
        f.contract_on_main({'stages': [], 'sweep_paths': [' covered.py']})
        git(f.work, 'reset', '-q', '--hard', 'origin/main')
        (f.work / ' covered.py').write_text('X = 1\n')
        git(f.work, 'add', ' covered.py')
        git(f.work, 'commit', '-qm', 'covered')
        self.assertEqual(self.requiring(f, f.work), ['port/checkpoints.json'])

    def test_contract_path_with_a_leading_space_kept(self) -> None:
        f = self.world()
        git(f.work, 'checkout', '-q', 'main')
        (f.work / ' port').mkdir()
        (f.work / ' port' / 'checkpoints.json').write_text(json.dumps({'sweep_paths': ['lib/']}) + '\n')
        git(f.work, 'add', ' port/checkpoints.json')
        git(f.work, 'commit', '-qm', 'contract')
        git(f.work, 'push', '-q', 'origin', 'main')
        git(f.work, 'checkout', '-q', 'feature')
        git(f.work, 'rebase', '-q', 'main')
        self.assertEqual(self.requiring(f, f.work), [])
        (f.work / 'lib').mkdir()
        (f.work / 'lib' / 'x.py').write_text('X = 1\n')
        git(f.work, 'add', 'lib/x.py')
        git(f.work, 'commit', '-qm', 'lib')
        self.assertEqual(self.requiring(f, f.work), [' port/checkpoints.json'])

    # S5: a contract that is not UTF-8 needs the sweep instead of crashing the gate.
    def test_sweep_required_for_a_contract_that_is_not_utf8(self) -> None:
        f = self.world()
        f.contract_on_main(b'\xff\xfe{"sweep_paths": ["lib/"]}\n')
        self.assertEqual(self.requiring(f, f.work), ['port/checkpoints.json'])
        self.assertFails(f, 'sweep', 'this repo tracks checkpoints.json (port/checkpoints.json)')

    # An empty PR base: the sweep cannot be checked against it, even with a passing sweep.
    def test_sweep_fails_when_the_pr_base_is_empty(self) -> None:
        # With a contract tracked, the scope check fails first on an empty base.
        f = self.world()
        f.track_checkpoints()
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)
        f.set_github(pr={'baseRefName': '', 'baseRefOid': None})
        self.assertFailsExactly(f, 'sweep', "cannot tell this PR's base, so the sweep cannot be checked against it")

    def retarget_to_head(self, f: Fixture) -> None:
        """Retarget the PR to a base branch `release` at the feature's head, so the receipt's base is now wrong.
        (record integrity can no longer be pointed at a wrong base: --base must name the PR's base branch.)"""
        git(f.work, 'push', '-q', 'origin', 'HEAD:refs/heads/release')
        git(f.work, 'fetch', '-q')
        f.set_github(pr={'baseRefName': 'release'})

    def test_base_branch_resolves_to_the_merge_base_after_main_moves(self) -> None:
        f = self.world()
        # main moves ahead on origin; the PR's base is still the merge-base.
        other = f.root / 'other'
        git(f.root, 'clone', '-q', str(f.origin), str(other))
        (other / 'README').write_text('x\n')
        git(other, 'add', 'README')
        git(other, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'main moves')
        original = f.base()
        git(other, 'push', '-q', 'origin', 'main')
        git(f.work, 'fetch', '-q')
        f.set_github()  # GitHub now reports the advanced main
        self.assertNotEqual(git(f.work, 'rev-parse', 'origin/main'), original)
        before = len(self.integrity_receipts(f))
        proc = f.gate('record', 'integrity', '--base', 'main', '--judge-model', 'gpt-6.2-sol',
                      '--author-model', 'claude-opus-5-5', '--rulings', str(f.rulings()))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual([r['base'] for r in self.integrity_receipts(f)[before:]], [original])
        code, checks = f.check()
        self.assertEqual(checks['integrity'][0], 'PASS', checks)

    def test_no_flags_needs_no_judge(self) -> None:
        f = self.world()
        # Restore the dropped assertion: the change no longer touches the test, so nothing is flagged.
        (f.work / 'test_app.py').write_text((f.work / 'test_app.py').read_text().replace(
            '        self.assertEqual(add(1, 2), 3)\n', '        self.assertEqual(add(1, 2), 3)\n        self.assertEqual(add(2, 2), 4)\n'))
        git(f.work, 'commit', '-qam', 'keep both assertions')
        git(f.work, 'push', '-q')
        f.set_github()
        self.assertEqual(f.flags(), [])
        proc = f.gate('record', 'integrity', '--base', 'main', '--author-model', 'claude-opus-5-5')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        f.gate('record', 'proof', '--', sys.executable, '-c', 'pass')
        f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
               '--verdict', 'APPROVE', '--rounds', '1', '--reviewed-base', f.base(), '--reviewed-head', f.head())
        code, checks = f.check()
        self.assertEqual(checks['integrity'], ('PASS', '0 flag(s), nothing to judge'), checks)

    def test_flags_still_need_a_judge(self) -> None:
        f = self.world()
        proc = f.gate('record', 'integrity', '--base', 'main', '--author-model', 'claude-opus-5-5')
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('--judge-model and --rulings', proc.stderr)

    def test_integrity_refused_on_a_dirty_tree(self) -> None:
        f = self.world()
        (f.work / 'app.py').write_text('def add(a, b):\n    return 0\n')
        proc = f.gate('record', 'integrity', '--base', 'main', '--judge-model', 'gpt-6.2-sol',
                      '--author-model', 'claude-opus-5-5', '--rulings', str(f.rulings()))
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('uncommitted', proc.stderr)

    def test_base_branch_not_fetched(self) -> None:
        # The check reads GitHub's base commit, not refs named main: with both refs gone it still holds, and it fails
        # once GitHub's base commit is one that was never fetched.
        f = self.world()
        git(f.work, 'update-ref', '-d', 'refs/remotes/origin/main')
        git(f.work, 'branch', '-D', 'main')
        self.assertEqual(f.check()[1]['integrity'][0], 'PASS')
        moved = self.moved_base_on_github(f)
        f.set_github(pr={'baseRefOid': moved})
        self.assertFailsExactly(f, 'integrity', f'fetch the PR base ({moved}): run `git fetch origin main`')

    def test_rulings_in_other_list_styles(self) -> None:
        f = self.world()
        styles = ['1. {i} KEEP R7 fine', '{i} - KEEP R7 fine', '{i} \u2014 KEEP R7 fine', '`{i}` `KEEP` R7 fine']
        for style in styles:
            g = f.copy(f.root.parent / (f.root.name + str(styles.index(style))))
            reply = ''.join(style.format(i=i) + '\n' for i in g.flags())
            path = g.root / 'reply.txt'
            path.write_text(reply)
            proc = g.gate('record', 'integrity', '--base', 'main', '--judge-model', 'gpt-6.2-sol',
                          '--author-model', 'claude-opus-5-5', '--rulings', str(path))
            self.assertEqual(proc.returncode, 0, style + proc.stderr)

    def test_base_mismatch_names_the_branch(self) -> None:
        f = self.world()
        base = f.base()
        self.retarget_to_head(f)
        self.assertFailsExactly(f, 'integrity', f'recorded on base {base[:12]}, but the PR base is {f.head()[:12]}; '
                                                'rescan with --base release')

    # -- the integrity base comes from GitHub's base commit, never a local branch or tag ------------------
    def record_integrity(self, f: Fixture, *extra: str, env: dict | None = None,
                         rulings: Path | None = None) -> subprocess.CompletedProcess:
        return f.gate('record', 'integrity', '--base', 'main', '--judge-model', 'gpt-6.2-sol',
                      '--author-model', 'claude-opus-5-5', '--rulings', str(rulings or f.rulings()), *extra, env=env)

    def integrity_receipts(self, f: Fixture) -> list[dict]:
        log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
        return [r for r in map(json.loads, log.read_text().splitlines()) if r.get('kind') == 'integrity']

    def test_integrity_base_ignores_a_local_main_or_tag_at_head(self) -> None:
        for i, kind in enumerate(('branch', 'tag')):
            with self.subTest(kind=kind):
                f = self.world(f'-{i}')
                true_base = f.base()
                flags = f.flags()
                rulings = f.rulings()  # judged on the real base, before main is pointed anywhere
                git(f.work, 'update-ref', '-d', 'refs/remotes/origin/main')
                if kind == 'branch':
                    git(f.work, 'branch', '-f', 'main', 'HEAD')
                else:
                    git(f.work, 'branch', '-D', 'main')
                    git(f.work, 'tag', 'main', 'HEAD')
                self.assertEqual(f.check()[1]['integrity'][0], 'PASS')  # the honest receipt still holds
                before = len(self.integrity_receipts(f))
                proc = f.gate('record', 'integrity', '--base', 'main', '--judge-model', 'gpt-6.2-sol',
                              '--author-model', 'claude-opus-5-5', '--rulings', str(rulings))
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual([(r['base'], r['flags']) for r in self.integrity_receipts(f)[before:]],
                                 [(true_base, flags)])
                self.assertEqual(f.check()[1]['integrity'][0], 'PASS')

    def test_integrity_base_not_fetched_from_github(self) -> None:
        f = self.world()
        moved = self.moved_base_on_github(f)
        f.set_github(pr={'baseRefOid': moved})
        self.assertFailsExactly(f, 'integrity', f'fetch the PR base ({moved}): run `git fetch origin main`')
        before = self.integrity_receipts(f)
        proc = self.record_integrity(f)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(proc.stderr, f'gate: fetch the PR base ({moved}): run `git fetch origin main`\n')
        self.assertEqual(self.integrity_receipts(f), before)

    def test_integrity_base_must_name_the_prs_base(self) -> None:
        f = self.world()
        before = self.integrity_receipts(f)
        for given in (f.head(), f.base(), 'origin/main', 'feature'):
            with self.subTest(given=given):
                proc = f.gate('record', 'integrity', '--base', given, '--judge-model', 'gpt-6.2-sol',
                              '--author-model', 'claude-opus-5-5', '--rulings', str(f.rulings()))
                self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                self.assertEqual(proc.stderr, f"gate: --base {given} is not this PR's base (main); pass --base main "
                                              'or leave it out\n')
        self.assertEqual(self.integrity_receipts(f), before)

    def test_integrity_without_a_pr_needs_the_fetched_base(self) -> None:
        f = self.world()
        true_base, flags = f.base(), f.flags()
        rulings = f.rulings()  # judged on the real base, while origin/main is still there
        env = f.env()
        env['TSTACK_GH'] = self.NO_PR_GH
        before = len(self.integrity_receipts(f))
        proc = self.record_integrity(f, env=env, rulings=rulings)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual([(r['base'], r['flags']) for r in self.integrity_receipts(f)[before:]], [(true_base, flags)])
        git(f.work, 'update-ref', '-d', 'refs/remotes/origin/main')  # only the local main is left
        before = self.integrity_receipts(f)
        proc = self.record_integrity(f, env=env, rulings=rulings)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(proc.stderr, 'gate: the base main is not fetched as origin/main; run `git fetch origin main`\n')
        self.assertEqual(self.integrity_receipts(f), before)

    def test_integrity_base_omitted_uses_the_prs_base(self) -> None:
        f = self.world()
        true_base, flags = f.base(), f.flags()
        before = len(self.integrity_receipts(f))
        proc = f.gate('record', 'integrity', '--judge-model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--rulings', str(f.rulings()))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual([(r['base'], r['flags']) for r in self.integrity_receipts(f)[before:]], [(true_base, flags)])

    def test_integrity_base_omitted_without_a_pr_refused(self) -> None:
        f = self.world()
        env = f.env()
        env['TSTACK_GH'] = self.NO_PR_GH
        before = self.integrity_receipts(f)
        proc = f.gate('record', 'integrity', '--judge-model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--rulings', str(f.rulings()), env=env)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(proc.stderr, 'gate: cannot read the PR base from gh (no pull requests found for branch '
                                      '"feature"); pass --base <target branch>, e.g. --base main\n')
        self.assertEqual(self.integrity_receipts(f), before)

    def check_pr(self, f: Fixture, number: int) -> dict:
        proc = f.gate('check', '--repo', 'owner/app', '--pr', str(number), '--json')
        return {c['name']: (c['status'], c['detail']) for c in json.loads(proc.stdout)['checks']}

    def test_each_pr_on_a_head_branch_is_checked_on_its_own_receipts(self) -> None:
        # PR 7 (into main) and PR 8 (into release) share the head. Recording PR 8 after PR 7 must not replace PR 7's
        # integrity and sweep receipts in gate check --pr 7, and each PR is judged on its own base.
        f = self.world()
        main = git(f.work, 'rev-parse', 'origin/main')
        git(f.work, 'checkout', '-qb', 'release', 'main')
        (f.work / 'notes.md').write_text('release notes\n')
        git(f.work, 'add', 'notes.md')
        git(f.work, 'commit', '-qm', 'release notes')
        git(f.work, 'push', '-q', 'origin', 'release')
        release = git(f.work, 'rev-parse', 'HEAD')
        git(f.work, 'checkout', '-q', 'feature')
        git(f.work, 'rebase', '-q', 'release')
        git(f.work, 'push', '-qf', 'origin', 'feature')
        f.set_github(other_prs={8: {'baseRefName': 'release', 'baseRefOid': release}})
        f.record_all(sweep=False)
        rulings = f.rulings()
        for extra, old_at in (((), main), (('--pr', '8'), release)):
            proc = f.gate('record', 'integrity', '--judge-model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                          '--rulings', str(rulings), *extra)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            proc = f.record_sweep(f.sweep_dir(f'sweep-{old_at[:7]}', old_at=old_at), *extra)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        flags = len(f.flags())
        for number in (7, 8):
            with self.subTest(pr=number):
                checks = self.check_pr(f, number)
                self.assertEqual(checks['integrity'], ('PASS', f'{flags} flag(s), all KEEP, judged by gpt-6.2-sol'))
                self.assertEqual(checks['sweep'], ('PASS', 'audit passed'))
        receipts = [r for r in map(json.loads, next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
                                   .read_text().splitlines()) if r['kind'] in ('integrity', 'sweep')]
        self.assertEqual([(r['kind'], r.get('pr')) for r in receipts[-4:]],
                         [('integrity', 7), ('sweep', 7), ('integrity', 8), ('sweep', 8)])

    def two_prs(self, f: Fixture) -> tuple[str, str]:
        """PR 7 merges feature into main and PR 8 merges it into release, which sits under feature. Returns the
        commits main and release point at."""
        main = git(f.work, 'rev-parse', 'origin/main')
        git(f.work, 'checkout', '-qb', 'release', 'main')
        (f.work / 'notes.md').write_text('release notes\n')
        git(f.work, 'add', 'notes.md')
        git(f.work, 'commit', '-qm', 'release notes')
        git(f.work, 'push', '-q', 'origin', 'release')
        release = git(f.work, 'rev-parse', 'HEAD')
        git(f.work, 'checkout', '-q', 'feature')
        git(f.work, 'rebase', '-q', 'release')
        git(f.work, 'push', '-qf', 'origin', 'feature')
        f.set_github(other_prs={8: {'baseRefName': 'release', 'baseRefOid': release}})
        f.record_all(sweep=False)
        return main, release

    def test_a_pass_for_one_pr_neither_blocks_nor_overrides_another_prs_skip(self) -> None:
        for i, order in enumerate(('sweep for 7 first', 'skip for 8 first')):
            with self.subTest(order):
                f = self.world(f'-{i}')
                main, _ = self.two_prs(f)
                sweep7 = lambda: f.record_sweep(f.sweep_dir(old_at=main))
                skip8 = lambda: f.gate('record', 'sweep', '--skip-reason', 'nothing to sweep for release', '--pr', '8')
                for step in ((sweep7, skip8) if i == 0 else (skip8, sweep7)):
                    proc = step()
                    self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(self.check_pr(f, 7)['sweep'], ('PASS', 'audit passed'))
                self.assertEqual(self.check_pr(f, 8)['sweep'], ('PASS', 'skipped (nothing to sweep for release)'))
                # The same PR's pass still blocks a skip, and a skip with no PR is for every PR, so it is blocked too.
                for extra in (('--pr', '7'), ()):
                    proc = f.gate('record', 'sweep', '--skip-reason', 'trying to bypass', *extra)
                    self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                    self.assertIn('already has a passing sweep', proc.stderr)

    def test_sweep_skip_is_for_the_pr_it_was_recorded_for(self) -> None:
        # A skip recorded for PR 8 doesn't satisfy PR 7, which has no sweep receipt of its own on this head.
        f = self.world()
        git(f.work, 'commit', '-q', '--allow-empty', '-m', 'one more')
        git(f.work, 'push', '-q')
        f.set_github(other_prs={8: {}})
        f.record_all(sweep=False)
        proc = f.gate('record', 'sweep', '--skip-reason', 'for PR 8', '--pr', '8')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.check_pr(f, 8)['sweep'], ('PASS', 'skipped (for PR 8)'))
        self.assertEqual(self.check_pr(f, 7)['sweep'][0], 'FAIL')

    def test_review_carry_over_uses_githubs_base_commit(self) -> None:
        # main moves on GitHub and the PR is rebased onto it; the local origin/main is then gone and the local main
        # still sits on the old base. The carry-over must compare patches against GitHub's base commit.
        f = self.world()
        other = f.root / 'other'
        git(f.root, 'clone', '-q', str(f.origin), str(other))
        (other / 'README').write_text('x\n')
        git(other, 'add', 'README')
        git(other, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'main moves')
        git(other, 'push', '-q', 'origin', 'main')
        git(f.work, 'fetch', '-q')
        git(f.work, 'rebase', '-q', 'origin/main')
        git(f.work, 'push', '-q', '--force-with-lease')
        f.set_github()
        f.gate('record', 'proof', '--', sys.executable, '-m', 'unittest', '-q', 'test_app')
        f.gate('record', 'answer-key', '--skip-reason', 'rebase check')
        f.gate('record', 'sweep', '--skip-reason', 'rebase check')
        self.assertEqual(self.record_integrity(f).returncode, 0)
        git(f.work, 'update-ref', '-d', 'refs/remotes/origin/main')
        code, checks = f.check()
        self.assertEqual(code, 0, checks)
        self.assertIn('same change', checks['review'][1])
        # GitHub's base commit not fetched: fail closed, never carry over.
        missing = self.moved_base_on_github(f)
        f.set_github(pr={'baseRefOid': missing})
        self.assertFailsExactly(f, 'review', f'fetch the PR base ({missing}): run `git fetch origin main`')

    def test_scan_found_next_to_the_skill(self) -> None:
        # test-integrity installed beside full-send (same skills folder) is found without the environment variable.
        f = self.world()
        skills = f.root / 'skills'
        shutil.copytree(Path(__file__).resolve().parents[1] / 'skills' / 'full-send', skills / 'full-send')
        scan = Path(os.environ.get('TSTACK_TEST_INTEGRITY_SCAN') or Path.home() / '.claude/skills/test-integrity/scan.py')
        (skills / 'test-integrity').mkdir()
        shutil.copy(scan, skills / 'test-integrity' / 'scan.py')
        env = f.env()
        env.pop('TSTACK_TEST_INTEGRITY_SCAN', None)
        env['HOME'] = str(f.root / 'empty-home')
        proc = subprocess.run([sys.executable, str(skills / 'full-send' / 'scripts' / 'gate'), 'check', '--repo', 'owner/app',
                               '--pr', '7', '--json'], cwd=f.work, env=env, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_review_pin_later_changes_on_head_blocks_earlier_approve_after_base_rewind(self) -> None:
        # Approve H at base A, then record CHANGES on H at base B, then rewind base back to A:
        # the newer CHANGES on HEAD must still block both gate check and gate merge.
        f = self.world()
        main_sha = git(f.work, 'rev-parse', 'origin/main')
        git(f.work, 'checkout', '-qb', 'stack', 'main')
        (f.work / 'stack.py').write_text('S = 1\n')
        git(f.work, 'add', 'stack.py')
        git(f.work, 'commit', '-qm', 'stack file')
        git(f.work, 'push', '-q', 'origin', 'stack')
        stack_sha = git(f.work, 'rev-parse', 'HEAD')
        git(f.work, 'checkout', '-q', 'feature')
        git(f.work, 'rebase', '-q', 'stack')
        git(f.work, 'push', '-qf', 'origin', 'feature')
        # Approve at base A (stack_sha).
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': stack_sha})
        f.record_all()
        # Move base to B (main_sha) and record CHANGES on the same HEAD.
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': main_sha})
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'CHANGES', '--rounds', '2', '--reviewed-base', main_sha, '--reviewed-head', f.head())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        # Rewind base back to A (stack_sha): newer CHANGES on HEAD must not be bypassed by older APPROVE at A.
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': stack_sha})
        self.assertFailsExactly(f, 'review', f'last review verdict on {f.head()[:12]} is CHANGES')
        mproc = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--method', 'merge')
        self.assertEqual(mproc.returncode, 1, mproc.stdout + mproc.stderr)
        self.assertIn('gate: not merging', mproc.stderr)

    def test_review_pin_restoring_earlier_head_does_not_override_later_changes(self) -> None:
        # Approve H1, amend/reword to H2 with the same diff, record CHANGES on H2, then restore H1:
        # the newer CHANGES on H2 for the same diff must still block H1.
        f = self.world()
        h1 = f.head()
        git(f.work, 'commit', '-q', '--amend', '-m', 'reworded head')
        git(f.work, 'push', '-qf')
        h2 = f.head()
        f.set_github()
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'CHANGES', '--rounds', '2', '--reviewed-base', f.base(), '--reviewed-head', h2)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        git(f.work, 'reset', '-q', '--hard', h1)
        git(f.work, 'push', '-qf')
        f.set_github()
        self.assertFailsExactly(f, 'review',
                                f'last review verdict on {h1[:12]} is CHANGES (same change as reviewed {h2[:12]}, rebased)')

    def test_checks_unreadable(self) -> None:
        f = self.world()
        (f.gh_dir / 'checks_error.txt').write_text('HTTP 401: Bad credentials')
        self.assertFails(f, 'checks', 'Bad credentials')
        proc = f.gate('merge', '--repo', 'owner/app', '--pr', '7')
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertFalse((f.gh_dir / 'merged.txt').exists())

    def test_protection_unreadable_for_non_admins(self) -> None:
        # Classic branch protection answers 403 to non-admins; the rules endpoint still lists required checks.
        f = self.world()
        (f.gh_dir / 'protection_status.txt').write_text('403')
        code, checks = f.check()
        self.assertEqual(code, 0, checks)
        f.set_github(checks=[{'name': 'bot', 'bucket': 'pass', 'link': ''}])
        self.assertFailsExactly(f, 'checks', 'required but never reported: test')

    def test_required_check_skipped(self) -> None:
        f = self.world()
        f.set_github(checks=[{'name': 'test', 'bucket': 'skipping', 'link': ''}, {'name': 'bot', 'bucket': 'pass', 'link': ''}])
        self.assertFailsExactly(f, 'checks', 'required but skipped: test')
        proc = f.gate('merge', '--repo', 'owner/app', '--pr', '7')
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertFalse((f.gh_dir / 'merged.txt').exists())

    def test_auto_merge_allows_checks_still_running(self) -> None:
        f = self.world()
        f.set_github(pr={'mergeStateStatus': 'BLOCKED'},
                     checks=[{'name': 'test', 'bucket': 'pending', 'link': ''}])
        proc = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--auto')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        args = (f.gh_dir / 'merged.txt').read_text().split()
        self.assertIn('--auto', args)

    def test_auto_waits_only_for_required_checks(self) -> None:
        # GitHub's auto-merge waits for required checks only; a non-required one still running could fail after the merge.
        f = self.world()
        f.set_github(checks=[{'name': 'test', 'bucket': 'pass', 'link': ''}, {'name': 'bot', 'bucket': 'pending', 'link': ''}])
        proc = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', '--auto')
        checks = {c['name']: (c['status'], c['detail']) for c in json.loads(proc.stdout)['checks']}
        self.assertEqual(proc.returncode, 1, checks)
        self.assertEqual(checks['checks'], ('FAIL', 'still running (not required, so auto-merge would not wait): bot'))
        proc = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--auto')
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertEqual([l for l in proc.stdout.splitlines() if l.startswith('FAIL ')],
                         ['FAIL checks: still running (not required, so auto-merge would not wait): bot'])
        self.assertFalse((f.gh_dir / 'merge_attempts.jsonl').exists())

    def test_auto_does_not_skip_a_missing_approval(self) -> None:
        f = self.world()
        f.set_github(pr={'mergeStateStatus': 'BLOCKED', 'reviewDecision': 'REVIEW_REQUIRED'},
                     checks=[{'name': 'test', 'bucket': 'pending', 'link': ''}])
        proc = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', '--auto')
        checks = {c['name']: (c['status'], c['detail']) for c in json.loads(proc.stdout)['checks']}
        self.assertEqual(proc.returncode, 1, checks)
        self.assertEqual(checks['merge_state'][0], 'FAIL', checks)
        self.assertIn('approval', checks['merge_state'][1])
        self.assertEqual(checks['checks'], ('PASS', 'required checks still running: test (auto-merge waits for them)'))
        proc = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--auto')
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertEqual([l for l in proc.stdout.splitlines() if l.startswith('FAIL ')],
                         ['FAIL merge_state: mergeStateStatus BLOCKED: a required approval is missing '
                          '(reviewDecision REVIEW_REQUIRED); ask the user'])
        self.assertFalse((f.gh_dir / 'merge_attempts.jsonl').exists())

    def test_check_auto_matches_merge_auto(self) -> None:
        f = self.world()
        f.set_github(pr={'mergeStateStatus': 'BLOCKED'}, checks=[{'name': 'test', 'bucket': 'pending', 'link': ''}])
        proc = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--auto')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_auto_merge_on_a_clean_pr_merges_directly(self) -> None:
        f = self.world()
        (f.gh_dir / 'auto_clean_error').write_text('')
        proc = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--auto')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        args = (f.gh_dir / 'merged.txt').read_text().split()
        self.assertNotIn('--auto', args)
        self.assertEqual(args[args.index('--match-head-commit') + 1], f.head())

    def test_integrity_accepts_suffixed_flag_ids(self) -> None:
        f = self.world()
        fake_scan = f.root / 'suffixed_scan.py'
        fake_scan.write_text(
            'import json, sys\n'
            'print(json.dumps({"flags": [{"id": "T-1234abcd"}, {"id": "T-1234abcd-2"}]}))\n'
            'sys.exit(1)\n'
        )
        rulings = f.root / 'suffixed_rulings.txt'
        rulings.write_text('T-1234abcd KEEP R7 fine\nT-1234abcd-2 KEEP R7 fine too\n')
        env = f.env()
        env['TSTACK_TEST_INTEGRITY_SCAN'] = str(fake_scan)
        proc = f.gate('record', 'integrity', '--base', 'main', '--judge-model', 'gpt-6.2-sol',
                      '--author-model', 'claude-opus-5-5', '--rulings', str(rulings), env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        chk = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env)
        checks = {c['name']: (c['status'], c['detail']) for c in json.loads(chk.stdout)['checks']}
        self.assertEqual(checks['integrity'], ('PASS', '2 flag(s), all KEEP, judged by gpt-6.2-sol'), checks)

    def test_answer_key_oracle_grade_and_old_code_grade_record_and_pass(self) -> None:
        f = self.world()
        head = f.head()
        base = f.base()
        receipts_log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))

        def read_ak() -> list[dict]:
            return [r for r in map(json.loads, receipts_log.read_text().splitlines()) if r.get('kind') == 'answer_key']

        fake_kt = f.root / 'fake_keytool_modes.py'
        fake_kt.write_text(
            'import json, os, sys\n'
            'args = sys.argv[1:]\n'
            'mode = args[0]\n'
            'def flag(n):\n'
            '    return args[args.index(n) + 1]\n'
            'assert mode in ("oracle-grade", "old-code-grade"), args\n'
            f'assert flag("--commit-sha") == {head!r}, args\n'
            'assert flag("--require-rules") == "R-1,R-2", args\n'
            'if mode == "oracle-grade":\n'
            '    assert flag("--oracle-a") == "echo oa" and flag("--oracle-b") == "echo ob"\n'
            '    digest = "a" * 64\n'
            'else:\n'
            f'    assert flag("--base-runner") == "echo base" and flag("--base-ref") == {base!r}\n'
            '    digest = "b" * 64\n'
            'if os.environ.get("OMIT_DIGEST") == "1":\n'
            '    print(json.dumps({"accepted": True, "commit_sha": flag("--commit-sha"), "failing_rules": [], "attempt": 1, "canary_leaked": False}))\n'
            '    sys.exit(0)\n'
            'if os.environ.get("BAD_DIGEST") == "1":\n'
            '    print(json.dumps({"accepted": True, "commit_sha": flag("--commit-sha"), "inputs_sha256": "not-64-hex", "failing_rules": [], "attempt": 1, "canary_leaked": False}))\n'
            '    sys.exit(0)\n'
            'if os.environ.get("OMIT_FAILING_RULES") == "1":\n'
            '    print(json.dumps({"accepted": True, "commit_sha": flag("--commit-sha"), "inputs_sha256": digest, "attempt": 1, "canary_leaked": False}))\n'
            '    sys.exit(0)\n'
            'print(json.dumps({"accepted": True, "commit_sha": flag("--commit-sha"), '
            '"inputs_sha256": digest, "failing_rules": [], "attempt": 1, "canary_leaked": False}))\n'
        )
        inputs_file = f.root / 'inputs.json'
        inputs_file.write_text('{"cases": []}\n')
        env = f.env()
        env['TSTACK_ANSWER_KEY_TOOL'] = str(fake_kt)

        # --skip-reason MUST reject mode-specific grading flags
        for extra in (['--base-ref', base], ['--model-a', 'gpt-6.2-sol'], ['--model-b', 'gemini-4-neon'], ['--require-rules', 'R-1']):
            bad_skip = f.gate('record', 'answer-key', '--skip-reason', 'not allowed', *extra, env=env)
            self.assertEqual(bad_skip.returncode, 2, bad_skip.stdout + bad_skip.stderr)

        # Missing inputs_sha256, malformed inputs_sha256, and missing failing_rules MUST each fail independently
        for bad_var in ('OMIT_DIGEST', 'BAD_DIGEST', 'OMIT_FAILING_RULES'):
            with self.subTest(bad_var=bad_var):
                before_bad = len(read_ak())
                bad_env = {**env, bad_var: '1'}
                bad_rec = f.gate('record', 'answer-key', '--grade-mode', 'oracle-grade',
                                 '--oracle-a', 'echo oa', '--model-a', 'gpt-6.2-sol',
                                 '--oracle-b', 'echo ob', '--model-b', 'gemini-4-neon',
                                 '--runner', 'echo cand', '--inputs', str(inputs_file),
                                 '--require-rules', 'R-1,R-2', env=bad_env)
                self.assertEqual(bad_rec.returncode, 1, bad_rec.stdout + bad_rec.stderr)
                self.assertEqual(len(read_ak()), before_bad)

        # oracle-grade appends a new answer_key receipt with exact grade_mode, head, and digest
        before_1 = len(read_ak())
        proc1 = f.gate('record', 'answer-key', '--grade-mode', 'oracle-grade',
                       '--oracle-a', 'echo oa', '--model-a', 'gpt-6.2-sol',
                       '--oracle-b', 'echo ob', '--model-b', 'gemini-4-neon',
                       '--runner', 'echo cand', '--inputs', str(inputs_file),
                       '--require-rules', 'R-1,R-2', env=env)
        self.assertEqual(proc1.returncode, 0, proc1.stdout + proc1.stderr)
        ak_after_1 = read_ak()
        self.assertEqual(len(ak_after_1), before_1 + 1)
        self.assertEqual(
            (ak_after_1[-1]['grade_mode'], ak_after_1[-1]['head'], ak_after_1[-1]['inputs_sha256'], ak_after_1[-1]['accepted']),
            ('oracle-grade', head, 'a' * 64, True),
        )
        chk1 = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env)
        checks1 = {c['name']: (c['status'], c['detail']) for c in json.loads(chk1.stdout)['checks']}
        self.assertEqual(chk1.returncode, 0, checks1)
        self.assertEqual(checks1['answer_key'][0], 'PASS', checks1)

        # old-code-grade appends a second new answer_key receipt with exact grade_mode, head, and digest
        proc2 = f.gate('record', 'answer-key', '--grade-mode', 'old-code-grade',
                       '--base-runner', 'echo base', '--base-ref', base,
                       '--runner', 'echo cand', '--inputs', str(inputs_file),
                       '--require-rules', 'R-1,R-2', env=env)
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        ak_after_2 = read_ak()
        self.assertEqual(len(ak_after_2), before_1 + 2)
        self.assertEqual(
            (ak_after_2[-1]['grade_mode'], ak_after_2[-1]['head'], ak_after_2[-1]['inputs_sha256'], ak_after_2[-1]['accepted']),
            ('old-code-grade', head, 'b' * 64, True),
        )
        chk2 = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env)
        checks2 = {c['name']: (c['status'], c['detail']) for c in json.loads(chk2.stdout)['checks']}
        self.assertEqual(chk2.returncode, 0, checks2)
        self.assertEqual(checks2['answer_key'][0], 'PASS', checks2)

    def _write_fake_canary(self, script_path: Path, mode: str, env_log: Path | None = None) -> None:
        base_sha = '1' * 40
        moved_sha = '2' * 40
        head_sha = '3' * 40
        merge_a = 'a' * 40
        merge_b = 'b' * 40
        script_path.write_text(
            'import json, os, sys\n'
            f'env_log = {str(env_log)!r} if {env_log is not None!r} else None\n'
            'if env_log:\n'
            '    with open(env_log, "w", encoding="utf-8") as ef:\n'
            '        json.dump({"keytool": os.environ.get("TSTACK_ANSWER_KEY_TOOL"), "scan": os.environ.get("TSTACK_TEST_INTEGRITY_SCAN")}, ef)\n'
            'assert "--json" in sys.argv[1:], sys.argv\n'
            f'mode = {mode!r}\n'
            'if mode == "fail_exit":\n'
            '    sys.stderr.write("canary variant failed\\n")\n'
            '    sys.exit(1)\n'
            'variants = [\n'
            '    {\n'
            '        "variant": "standard", "runId": "fs-canary-std",\n'
            f'        "baseSha": {base_sha!r}, "movedBaseSha": None,\n'
            f'        "headSha": {head_sha!r}, "mergeCommitSha": {merge_a!r},\n'
            '        "scannedFlagCount": 1,\n'
            '        "receipts": ["proof", "answer-key", "sweep", "integrity", "review"],\n'
            '    },\n'
            '    {\n'
            '        "variant": "moving_base", "runId": "fs-canary-mb",\n'
            f'        "baseSha": {base_sha!r}, "movedBaseSha": {moved_sha!r},\n'
            f'        "headSha": {head_sha!r}, "mergeCommitSha": {merge_b!r},\n'
            '        "scannedFlagCount": 1,\n'
            '        "receipts": ["proof", "answer-key", "sweep", "integrity", "review"],\n'
            '    },\n'
            ']\n'
            'if mode == "missing_moving_base":\n'
            '    variants = [variants[0]]\n'
            'elif mode == "no_moved_sha":\n'
            '    variants[1]["movedBaseSha"] = None\n'
            'elif mode == "zero_flags":\n'
            '    variants[0]["scannedFlagCount"] = 0\n'
            'elif mode == "bad_merge_sha":\n'
            f'    variants[0]["mergeCommitSha"] = {base_sha!r}\n'
            'print(json.dumps({"ok": True, "variants": variants}))\n',
            encoding='utf-8',
        )

    def _materialize_proof6_run(
        self,
        run_dir: Path,
        *,
        driver_repo: Path | None,
        run_created_ts: str,
        include_lock_snapshot: bool = True,
        lock_bytes_override: bytes | None = None,
        mutate_entries: Any = None,
    ) -> Path:
        """Materialize the captured 176-line Proof-6 run fixture with only machine paths remapped."""
        fixture_dir = Path(__file__).resolve().parent / 'fixtures' / 'proof6_run'
        run_dir.mkdir(parents=True, exist_ok=True)
        raw = (fixture_dir / 'journal.jsonl').read_text(encoding='utf-8')
        driver_str = str(driver_repo) if driver_repo is not None else '/nonexistent/driver-repo'
        remapped = (
            raw.replace('__DRIVER_REPO__', driver_str)
               .replace('__RUN_DIR__', str(run_dir))
               .replace('__TARGET_REPO__', str(run_dir.parent / 'proof-repo'))
               .replace('__BUN_BIN__', 'bun')
        )
        entries = [json.loads(line) for line in remapped.splitlines()]
        entries[0]['ts'] = run_created_ts
        if mutate_entries is not None:
            entries = mutate_entries(entries)
        (run_dir / 'journal.jsonl').write_text(
            '\n'.join(json.dumps(e) for e in entries) + '\n',
            encoding='utf-8',
        )
        lock_dst = run_dir / 'lock.json'
        if include_lock_snapshot:
            lock_dst.write_bytes(
                lock_bytes_override if lock_bytes_override is not None
                else (fixture_dir / 'lock.json').read_bytes()
            )
        elif lock_dst.exists():
            lock_dst.unlink()
        return run_dir


if __name__ == '__main__':
    unittest.main()
