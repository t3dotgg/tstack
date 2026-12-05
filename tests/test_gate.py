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
from fixture import FAKE_AUDIT, GATE, Fixture, git  # noqa: E402  (the fixture lives with the skill so its selftest can use it)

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

    def test_sweep_pass_records_what_the_audit_returned(self) -> None:
        f = self.world()
        d = f.sweep_dir()
        proc = f.record_sweep(d)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        audit_out = subprocess.run([sys.executable, str(FAKE_AUDIT), '--handback', str(d), '--json'],
                                   capture_output=True).stdout
        r = self.last_receipt(f)
        self.assertEqual({k: r[k] for k in ('kind', 'head', 'ok', 'audit_sha256', 'coverage_unaudited', 'new_cmd',
                                            'new_sha256', 'base', 'old_commit')},
                         {'kind': 'sweep', 'head': f.head(), 'ok': True,
                          'audit_sha256': hashlib.sha256(audit_out).hexdigest(), 'coverage_unaudited': [],
                          'new_cmd': f.new_cmd(),
                          'new_sha256': {sub: hashlib.sha256((d / sub / 'new.jsonl').read_bytes()).hexdigest()
                                         for sub in ('run', 'isolated', 'directed')},
                          'base': 'main', 'old_commit': f.base()})
        self.assertNotIn('old_sha256', r)
        code, checks = f.check()
        self.assertEqual(code, 0, checks)
        self.assertEqual(checks['sweep'], ('PASS', 'audit passed'))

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

    def test_sweep_audit_failed(self) -> None:
        f = self.world()
        proc = f.record_sweep(f.sweep_dir(ok=False))
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertEqual((self.last_receipt(f)['kind'], self.last_receipt(f)['ok']), ('sweep', False))
        self.assertFailsExactly(f, 'sweep', f'the sweep audit failed on {f.head()[:12]}; fix the regressions or explain '
                                            f'them in groups.json, sweep again, then {RECORD_SWEEP}')

    def test_sweep_from_an_older_commit(self) -> None:
        f = self.world()
        f.track_checkpoints()
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)
        code, checks = f.check()
        self.assertEqual(code, 0, checks)
        (f.work / 'app.py').write_text('def add(a, b):\n    return a + b + 0\n')
        git(f.work, 'commit', '-qam', 'later change')
        git(f.work, 'push', '-q')
        f.set_github()
        f.record_all(sweep=False)
        self.assertFailsExactly(f, 'sweep', f'no sweep receipt on {f.head()[:12]}; this repo tracks checkpoints.json '
                                            f'(port/checkpoints.json), so run {RECORD_SWEEP} after the last commit')

    def test_sweep_missing_without_checkpoints(self) -> None:
        f = self.world()
        (f.work / 'app.py').write_text('def add(a, b):\n    return a + b + 0\n')
        git(f.work, 'commit', '-qam', 'later change')
        git(f.work, 'push', '-q')
        f.set_github()
        f.record_all(sweep=False)
        self.assertFailsExactly(f, 'sweep', f'no sweep receipt on {f.head()[:12]}; run {RECORD_SWEEP} '
                                            '(or `gate record sweep --skip-reason "<why>"` when the repo tracks no '
                                            'checkpoints.json) after the last commit')

    def test_sweep_skip_refused_after_a_pass(self) -> None:
        f = self.world()
        self.assertEqual(f.record_sweep(f.sweep_dir()).returncode, 0)
        proc = f.gate('record', 'sweep', '--skip-reason', 'trying to bypass')
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('already has a passing sweep', proc.stderr)
        code, checks = f.check()
        self.assertEqual(checks['sweep'], ('PASS', 'audit passed'))

    def test_sweep_check_line_discloses_unaudited_coverage(self) -> None:
        f = self.world()
        d = f.sweep_dir(unaudited=[{'tool': 'record.ts', 'sweeps': ['run'], 'reason': 'not_recorded'},
                                   {'tool': 'cov.py', 'sweeps': ['run', 'directed'], 'reason': 'reported_by_cmd'}])
        self.assertEqual(f.record_sweep(d).returncode, 0)
        code, checks = f.check()
        self.assertEqual(code, 0, checks)
        self.assertEqual(checks['sweep'], ('PASS', 'audit passed (old-side coverage not recorded: record.ts on run; '
                                                   'old-side coverage reported by the command, not independently '
                                                   'measured: cov.py on run, directed)'))
        proc = f.gate('check', '--repo', 'owner/app', '--pr', '7')
        self.assertIn('\nPASS sweep: audit passed (old-side coverage not recorded: record.ts on run; ', '\n' + proc.stdout)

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

    def test_review_pin_base_rewind_before_and_after_record(self) -> None:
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
        # Rewind BEFORE record review: record review must refuse immediately.
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': main_sha})
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'APPROVE', '--rounds', '1', '--reviewed-base', stack_sha, '--reviewed-head', f.head())
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(
            proc.stderr,
            f"gate: the PR's base moved since the review (expected merge-base {main_sha[:12]}, got {stack_sha[:12]}); "
            f'use `git merge-base HEAD {main_sha[:12]}` and review again\n',
        )
        # Record while base is at stack, then rewind AFTER record review: gate check and gate merge refuse.
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': stack_sha})
        f.record_all()
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': main_sha})
        self.assertFailsExactly(f, 'review', f"the PR's base moved since the review at {stack_sha[:12]}; review again")
        mproc = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--method', 'merge')
        self.assertEqual(mproc.returncode, 1, mproc.stdout + mproc.stderr)
        self.assertIn('gate: not merging', mproc.stderr)

    def test_review_pin_validates_reviewed_base_and_head_args(self) -> None:
        f = self.world()
        base_sha, head_sha = f.base(), f.head()
        # Abbreviated SHA refused.
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'APPROVE', '--rounds', '1', '--reviewed-base', base_sha[:12], '--reviewed-head', head_sha)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('full commit SHA', proc.stderr)
        # Branch name refused.
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'APPROVE', '--rounds', '1', '--reviewed-base', 'main', '--reviewed-head', head_sha)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('full commit SHA', proc.stderr)
        # Stale --reviewed-head refused.
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'APPROVE', '--rounds', '1', '--reviewed-base', base_sha, '--reviewed-head', base_sha)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(
            proc.stderr,
            f'gate: head moved since the review (HEAD is {head_sha[:12]}, --reviewed-head is {base_sha[:12]}); review again\n',
        )
        # Non-ancestor --reviewed-base refused.
        git(f.work, 'checkout', '-qb', 'side', 'main')
        (f.work / 'side.py').write_text('S = 1\n')
        git(f.work, 'add', 'side.py')
        git(f.work, 'commit', '-qm', 'side')
        side_sha = git(f.work, 'rev-parse', 'HEAD')
        git(f.work, 'checkout', '-q', 'feature')
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'APPROVE', '--rounds', '1', '--reviewed-base', side_sha, '--reviewed-head', head_sha)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn('not an ancestor of HEAD', proc.stderr)

    def test_review_pin_legacy_receipt_and_verdict_precedence(self) -> None:
        # Legacy receipt (no diff_sha256) fails with the upgrade message.
        f = self.world('-legacy')
        log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
        legacy = {
            'at': '2026-01-01T00:00:00+00:00', 'author_model': 'claude-opus-5-5',
            'head': f.head(), 'kind': 'review', 'model': 'gpt-6.2-sol',
            'prev': None, 'rounds': 1, 'verdict': 'APPROVE',
        }
        line = json.dumps(legacy, sort_keys=True)
        log.write_text(line + '\n')
        log.with_suffix('.tip').write_text(hashlib.sha256(line.encode()).hexdigest() + '\n')
        self.assertFailsExactly(
            f, 'review',
            'review recorded before the gate pinned the reviewed diff; review again (sol-loop), then '
            '`gate record review --reviewed-base <base-sha> --reviewed-head <head-sha> ...`',
        )
        # Recording a pinned APPROVE after the legacy receipt passes.
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'APPROVE', '--rounds', '1', '--reviewed-base', f.base(), '--reviewed-head', f.head())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        _, checks = f.check()
        self.assertEqual(checks['review'], ('PASS', 'approved by gpt-6.2-sol in 1 round(s)'))
        # A later CHANGES verdict on the same diff is not bypassed by the earlier APPROVE after a rebase.
        proc = f.gate('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
                      '--verdict', 'CHANGES', '--rounds', '2', '--reviewed-base', f.base(), '--reviewed-head', f.head())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        old_head = f.head()
        git(f.work, 'checkout', '-q', 'main')
        (f.work / 'README.md').write_text('x\n')
        git(f.work, 'add', 'README.md')
        git(f.work, 'commit', '-qm', 'main readme')
        git(f.work, 'push', '-q', 'origin', 'main')
        git(f.work, 'checkout', '-q', 'feature')
        git(f.work, 'rebase', '-q', 'origin/main')
        git(f.work, 'push', '-qf')
        f.set_github()
        self.assertFailsExactly(f, 'review',
                                f'last review verdict on {f.head()[:12]} is CHANGES (same change as reviewed {old_head[:12]}, rebased)')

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

    def test_answer_key_oracle_files_forwarded_and_rejected_with_skip(self) -> None:
        f = self.world()
        head = f.head()
        fake_kt = f.root / 'fake_keytool_of.py'
        oa = f.root / 'oracle_a.py'
        ob = f.root / 'oracle_b.py'
        oa.write_text('print("{}")\n')
        ob.write_text('print("{}")\n')
        inputs_file = f.root / 'inputs.json'
        inputs_file.write_text('{"cases": []}\n')
        fake_kt.write_text(
            'import json, sys\n'
            'args = sys.argv[1:]\n'
            'idx = args.index("--oracle-files")\n'
            f'assert args[idx + 1:idx + 3] == [{str(oa)!r}, {str(ob)!r}], args\n'
            f'print(json.dumps({{"accepted": True, "commit_sha": {head!r}, "inputs_sha256": "c" * 64, "failing_rules": [], "attempt": 1, "canary_leaked": False}}))\n'
        )
        env = f.env()
        env['TSTACK_ANSWER_KEY_TOOL'] = str(fake_kt)
        bad_skip = f.gate('record', 'answer-key', '--skip-reason', 'not allowed', '--oracle-files', str(oa), env=env)
        self.assertEqual(bad_skip.returncode, 2, bad_skip.stdout + bad_skip.stderr)
        self.assertEqual(bad_skip.stderr.strip(), 'gate: pass either --skip-reason or grading flags, not both')

        # Bare --oracle-files with zero paths MUST be rejected by argparse (nargs='+')
        bare_flag = f.gate('record', 'answer-key', '--skip-reason', 'not allowed', '--oracle-files', env=env)
        self.assertEqual(bare_flag.returncode, 2, bare_flag.stdout + bare_flag.stderr)
        self.assertEqual(
            bare_flag.stderr.strip().splitlines()[-1],
            'gate record answer-key: error: argument --oracle-files: expected at least one argument',
        )

        # --oracle-files without --files MUST be rejected cleanly (never silently dropped)
        bad_no_files = f.gate(
            'record', 'answer-key', '--grade-mode', 'oracle-grade',
            '--oracle-a', 'echo oa', '--model-a', 'gpt-6.2-sol',
            '--oracle-b', 'echo ob', '--model-b', 'gemini-4-neon',
            '--runner', 'echo cand', '--inputs', str(inputs_file),
            '--oracle-files', str(oa), str(ob),
            env=env,
        )
        self.assertEqual(bad_no_files.returncode, 2, bad_no_files.stdout + bad_no_files.stderr)
        self.assertEqual(bad_no_files.stderr.strip(), 'gate: --oracle-files requires --files')

        # --oracle-files outside oracle-grade mode MUST be rejected
        bad_mode = f.gate(
            'record', 'answer-key', '--grade-mode', 'old-code-grade',
            '--base-runner', 'echo base', '--base-ref', f.base(),
            '--runner', 'echo cand', '--inputs', str(inputs_file),
            '--files', 'app.py', '--oracle-files', str(oa),
            env=env,
        )
        self.assertEqual(bad_mode.returncode, 2, bad_mode.stdout + bad_mode.stderr)
        self.assertEqual(bad_mode.stderr.strip(), 'gate: --oracle-files is only valid with --grade-mode oracle-grade')

        # Binary assets stay hashed in --files while --candidate-files forwards only UTF-8 text files!
        (f.work / 'icon.png').write_bytes(b'\x89PNG\r\n\x1a\n\x00\xff')
        subprocess.run(['git', '-C', str(f.work), 'add', 'icon.png'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'commit', '-q', '-m', 'add binary icon'], check=True)
        head = f.head()

        # Binary-only --files with explicit --oracle-files MUST be rejected cleanly (never silently dropped)
        bad_binary_only = f.gate(
            'record', 'answer-key', '--grade-mode', 'oracle-grade',
            '--oracle-a', 'echo oa', '--model-a', 'gpt-6.2-sol',
            '--oracle-b', 'echo ob', '--model-b', 'gemini-4-neon',
            '--runner', 'echo cand', '--inputs', str(inputs_file),
            '--files', 'icon.png', '--oracle-files', str(oa), str(ob),
            env=env,
        )
        self.assertEqual(bad_binary_only.returncode, 2, bad_binary_only.stdout + bad_binary_only.stderr)
        self.assertEqual(
            bad_binary_only.stderr.strip(),
            'gate: --oracle-files requires at least one UTF-8 text file in --files',
        )

        fake_kt.write_text(
            'import json, sys\n'
            'args = sys.argv[1:]\n'
            'def get_list(flag):\n'
            '    i = args.index(flag) + 1\n'
            '    out = []\n'
            '    while i < len(args) and not args[i].startswith("--"):\n'
            '        out.append(args[i])\n'
            '        i += 1\n'
            '    return out\n'
            f'assert get_list("--oracle-files") == [{str(oa)!r}, {str(ob)!r}], args\n'
            'assert get_list("--files") == ["app.py", "icon.png"], args\n'
            'assert get_list("--candidate-files") == ["app.py"], args\n'
            f'print(json.dumps({{"accepted": True, "commit_sha": {head!r}, "inputs_sha256": "c" * 64, "failing_rules": [], "attempt": 1, "canary_leaked": False}}))\n'
        )
        receipts_log = next((f.work / '.git' / 'tstack-gate').rglob('receipts.jsonl'))
        before_ak = [r for r in map(json.loads, receipts_log.read_text().splitlines()) if r.get('kind') == 'answer_key']
        proc = f.gate(
            'record', 'answer-key', '--grade-mode', 'oracle-grade',
            '--oracle-a', 'echo oa', '--model-a', 'gpt-6.2-sol',
            '--oracle-b', 'echo ob', '--model-b', 'gemini-4-neon',
            '--runner', 'echo cand', '--inputs', str(inputs_file),
            '--files', 'app.py', 'icon.png', '--oracle-files', str(oa), str(ob),
            env=env,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        after_ak = [r for r in map(json.loads, receipts_log.read_text().splitlines()) if r.get('kind') == 'answer_key']
        self.assertEqual(len(after_ak), len(before_ak) + 1)
        latest = after_ak[-1]
        self.assertEqual(latest['head'], head)
        self.assertEqual(latest['inputs_sha256'], 'c' * 64)
        self.assertIs(latest['accepted'], True)
        self.assertEqual(
            latest['files'],
            {
                'app.py': hashlib.sha256((f.work / 'app.py').read_bytes()).hexdigest(),
                'icon.png': hashlib.sha256((f.work / 'icon.png').read_bytes()).hexdigest(),
            },
        )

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

    def test_canary_gate_required_for_driver_gate_keytool_and_scan_prs(self) -> None:
        f = self.world()
        # 1. Repo has skills/full-send/driver/ on main, but PR does NOT touch driver/scripts/keytool/scan -> PASS not required.
        subprocess.run(['git', '-C', str(f.work), 'checkout', '-q', 'main'], check=True)
        (f.work / 'skills' / 'full-send' / 'driver').mkdir(parents=True, exist_ok=True)
        (f.work / 'skills' / 'full-send' / 'driver' / 'driver.ts').write_text('export const v = 0;\n')
        subprocess.run(['git', '-C', str(f.work), 'add', 'skills'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qm', 'add driver on main'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-q', 'origin', 'main'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'checkout', '-q', 'feature'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'rebase', '-q', 'main'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        f.set_github()
        f.record_all()
        chk_ut = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_ut.returncode, 0, chk_ut.stdout + chk_ut.stderr)
        checks_ut = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_ut.stdout)['checks']}
        self.assertEqual(checks_ut['canary'], ('PASS', 'not required (PR does not touch driver, gate, keytool, or scan)'))

        # 2. Touch skills/full-send/driver/ -> canary is REQUIRED immediately and blocks gate check & gate merge.
        (f.work / 'skills' / 'full-send' / 'driver' / 'driver.ts').write_text('export const v = 1;\n')
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qam', 'touch driver'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-q'], check=True)
        f.set_github()
        f.record_all()
        driver_head = f.head()

        chk_miss = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_miss.returncode, 1, chk_miss.stdout + chk_miss.stderr)
        checks_miss = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_miss.stdout)['checks']}
        self.assertEqual(checks_miss['canary'][0], 'FAIL', checks_miss)
        merge_blocked = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--method', 'merge')
        self.assertEqual(merge_blocked.returncode, 1, merge_blocked.stdout + merge_blocked.stderr)
        self.assertIn('FAIL canary:', merge_blocked.stdout)
        self.assertFalse((f.gh_dir / 'merged.txt').exists())

        # 3. Bad canary runs are refused by `gate record canary`.
        for bad_mode, expected_err in (
            ('fail_exit', 'replay canary failed'),
            ('missing_moving_base', 'missing required variant(s): moving_base'),
            ('no_moved_sha', 'moving_base variant must record a distinct 40-hex movedBaseSha'),
            ('zero_flags', 'must exercise real scan.py'),
            ('bad_merge_sha', 'invalid mergeCommitSha'),
        ):
            bad_script = f.root / f'canary_{bad_mode}.py'
            self._write_fake_canary(bad_script, bad_mode)
            env = f.env()
            env['TSTACK_CANARY_CMD'] = f'{sys.executable} {bad_script}'
            proc = f.gate('record', 'canary', env=env)
            self.assertEqual(proc.returncode, 1, f'{bad_mode}: {proc.stdout}{proc.stderr}')
            self.assertIn(expected_err, proc.stderr, f'{bad_mode}: {proc.stderr}')

        # 4. Passing canary records hash-chained receipt and unblocks `gate check` + `gate merge`.
        ok_script = f.root / 'canary_ok.py'
        self._write_fake_canary(ok_script, 'ok')
        env_ok = f.env()
        env_ok['TSTACK_CANARY_CMD'] = f'{sys.executable} {ok_script}'
        rec_ok = f.gate('record', 'canary', env=env_ok)
        self.assertEqual(rec_ok.returncode, 0, rec_ok.stdout + rec_ok.stderr)

        chk_pass = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_pass.returncode, 0, chk_pass.stdout + chk_pass.stderr)
        checks_pass = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_pass.stdout)['checks']}
        self.assertEqual(checks_pass['canary'], ('PASS', f'passed (standard, moving_base) on {driver_head[:12]}'))
        merge_ok = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--method', 'merge')
        self.assertEqual(merge_ok.returncode, 0, merge_ok.stdout + merge_ok.stderr)
        self.assertTrue((f.gh_dir / 'merged.txt').exists())

        # 5. A new commit touching skills/answer-key/keytool.py + skills/test-integrity/scan.py invalidates old receipt
        #    and `gate record canary` forwards the repo's HEAD keytool.py and scan.py paths via env vars.
        (f.work / 'skills' / 'answer-key').mkdir(parents=True, exist_ok=True)
        (f.work / 'skills' / 'test-integrity').mkdir(parents=True, exist_ok=True)
        kt_file = f.work / 'skills' / 'answer-key' / 'keytool.py'
        sc_file = f.work / 'skills' / 'test-integrity' / 'scan.py'
        kt_file.write_text('# head keytool\n')
        sc_file.write_text('# head scan\n')
        subprocess.run(['git', '-C', str(f.work), 'add', 'skills'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qm', 'touch keytool and scan'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-q'], check=True)
        f.set_github()
        f.record_all()

        chk_stale = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_stale.returncode, 1, chk_stale.stdout + chk_stale.stderr)
        checks_stale = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_stale.stdout)['checks']}
        self.assertEqual(checks_stale['canary'][0], 'FAIL', checks_stale)

        env_log = f.root / 'canary_env.json'
        env_script = f.root / 'canary_env_check.py'
        self._write_fake_canary(env_script, 'ok', env_log=env_log)
        env2 = f.env()
        env2['TSTACK_CANARY_CMD'] = f'{sys.executable} {env_script}'
        rec2 = f.gate('record', 'canary', env=env2)
        self.assertEqual(rec2.returncode, 0, rec2.stdout + rec2.stderr)
        recorded_env = json.loads(env_log.read_text(encoding='utf-8'))
        self.assertEqual(Path(recorded_env['keytool']).resolve(), kt_file.resolve())
        self.assertEqual(Path(recorded_env['scan']).resolve(), sc_file.resolve())

        # 6. Fresh PR whose SOLE scoped change is renaming an unchanged driver file out of scope,
        #    with diff.renames=true and diff.relative=true, checked/merged from a subdirectory.
        f2 = self.world('-rename')
        subprocess.run(['git', '-C', str(f2.work), 'checkout', '-q', 'main'], check=True)
        (f2.work / 'skills' / 'full-send' / 'driver').mkdir(parents=True, exist_ok=True)
        (f2.work / 'skills' / 'full-send' / 'driver' / 'driver.ts').write_text('export const v = 0;\n')
        (f2.work / 'sub').mkdir(exist_ok=True)
        (f2.work / 'sub' / 'keep.txt').write_text('keep\n')
        subprocess.run(['git', '-C', str(f2.work), 'add', 'skills', 'sub'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'commit', '-qm', 'add driver and sub on main'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'push', '-q', 'origin', 'main'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'checkout', '-q', 'feature'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'rebase', '-q', 'main'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'config', 'diff.renames', 'true'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'config', 'diff.relative', 'true'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'mv', 'skills/full-send/driver/driver.ts', 'moved_out.ts'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'commit', '-qm', 'rename driver out of scope'], check=True)
        subprocess.run(['git', '-C', str(f2.work), 'push', '-qf', 'origin', 'feature'], check=True)
        f2.set_github()
        f2.record_all()

        sub_cwd = f2.work / 'sub'
        chk_rename = f2.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', cwd=sub_cwd)
        self.assertEqual(chk_rename.returncode, 1, chk_rename.stdout + chk_rename.stderr)
        checks_rename = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_rename.stdout)['checks']}
        self.assertEqual(checks_rename['canary'][0], 'FAIL', checks_rename)
        self.assertIn('no replay canary receipt', checks_rename['canary'][1])
        merge_rename = f2.gate('merge', '--repo', 'owner/app', '--pr', '7', '--method', 'merge', cwd=sub_cwd)
        self.assertEqual(merge_rename.returncode, 1, merge_rename.stdout + merge_rename.stderr)
        self.assertIn('FAIL canary:', merge_rename.stdout)
        self.assertFalse((f2.gh_dir / 'merged.txt').exists())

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

    def test_e2e_gate_enforces_real_run_receipt_when_enabled(self) -> None:
        from datetime import datetime, timedelta, timezone
        fixture_dir = Path(__file__).resolve().parent / 'fixtures' / 'proof6_run'
        lock_bytes = (fixture_dir / 'lock.json').read_bytes()
        f = self.world('-e2e')
        ok_canary = f.root / 'canary_ok.py'
        self._write_fake_canary(ok_canary, 'ok')
        canary_env = f.env()
        canary_env['TSTACK_CANARY_CMD'] = f'{sys.executable} {ok_canary}'

        # 1. On main: create skills/full-send/driver/ + real Proof-6 lock.json + gate.json with require_e2e_receipt=false.
        subprocess.run(['git', '-C', str(f.work), 'checkout', '-q', 'main'], check=True)
        driver_dir = f.work / 'skills' / 'full-send' / 'driver'
        driver_dir.mkdir(parents=True, exist_ok=True)
        (driver_dir / 'driver.ts').write_text('export const v = 0;\n')
        (driver_dir / 'lock.json').write_bytes(lock_bytes)
        gate_cfg = f.work / 'skills' / 'full-send' / 'gate.json'
        gate_cfg.write_text('{"require_e2e_receipt": false}\n')
        subprocess.run(['git', '-C', str(f.work), 'add', 'skills'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qm', 'add driver and gate.json false'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-q', 'origin', 'main'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'checkout', '-q', 'feature'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'rebase', '-q', 'main'], check=True)

        # Touch driver while require_e2e_receipt=false -> e2e check passes as not required.
        (driver_dir / 'driver.ts').write_text('export const v = 1;\n')
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qam', 'touch driver while disabled'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        f.set_github()
        f.record_all()
        self.assertEqual(f.gate('record', 'canary', env=canary_env).returncode, 0)
        chk_off = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_off.returncode, 0, chk_off.stdout + chk_off.stderr)
        checks_off = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_off.stdout)['checks']}
        self.assertEqual(checks_off['e2e'], ('PASS', 'not required (require_e2e_receipt is false)'))

        # 2. Base-tip enablement: flip require_e2e_receipt=true on main AFTER feature diverged.
        #    Even though the merge-base still has false, live base tip has true -> MUST require e2e!
        subprocess.run(['git', '-C', str(f.work), 'checkout', '-q', 'main'], check=True)
        gate_cfg.write_text('{"require_e2e_receipt": true}\n')
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qam', 'enable require_e2e_receipt'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-q', 'origin', 'main'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'checkout', '-q', 'feature'], check=True)
        f.set_github()
        chk_tip = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_tip.returncode, 1, chk_tip.stdout + chk_tip.stderr)
        checks_tip = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_tip.stdout)['checks']}
        self.assertEqual(
            checks_tip['e2e'],
            ('FAIL', f'no real-run e2e receipt on {f.head()[:12]} (PR touches 1 skills/full-send/driver/ file(s)); '
                     'run `gate record e2e --run-dir <dir>` after the last commit'),
        )

        # 3. Non-driver PR with require_e2e_receipt=true passes e2e as not required.
        subprocess.run(['git', '-C', str(f.work), 'reset', '--hard', '-q', 'origin/main'], check=True)
        (f.work / 'README.md').write_text('docs only\n')
        subprocess.run(['git', '-C', str(f.work), 'add', 'README.md'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qm', 'docs only'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        f.set_github()
        f.record_all()
        chk_docs = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_docs.returncode, 0, chk_docs.stdout + chk_docs.stderr)
        checks_docs = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_docs.stdout)['checks']}
        self.assertEqual(checks_docs['e2e'], ('PASS', 'not required (PR does not touch skills/full-send/driver/)'))

        # 4. Fail-before: touch skills/full-send/driver/ with require_e2e_receipt=true -> blocks check & merge,
        #    both from repo root and from a subdirectory (skills/full-send/).
        (driver_dir / 'driver.ts').write_text('export const v = 2;\n')
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qam', 'change driver'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        driver_commit = f.head()
        f.set_github()
        f.record_all()
        self.assertEqual(f.gate('record', 'canary', env=canary_env).returncode, 0)

        expected_missing = (
            'FAIL',
            f'no real-run e2e receipt on {driver_commit[:12]} (PR touches 1 skills/full-send/driver/ file(s)); '
            'run `gate record e2e --run-dir <dir>` after the last commit',
        )
        for cwd in (f.work, f.work / 'skills' / 'full-send'):
            chk_miss = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', cwd=cwd)
            self.assertEqual(chk_miss.returncode, 1, chk_miss.stdout + chk_miss.stderr)
            checks_miss = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_miss.stdout)['checks']}
            self.assertEqual(checks_miss['e2e'], expected_missing)
        merge_miss = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--method', 'merge')
        self.assertEqual(merge_miss.returncode, 1, merge_miss.stdout + merge_miss.stderr)
        self.assertIn(f'FAIL e2e: {expected_missing[1]}', merge_miss.stdout)
        self.assertFalse((f.gh_dir / 'merged.txt').exists())

        # 5. Anti-bypass: flipping gate.json to false OR deleting it inside the driver PR still fails with exact
        #    missing-receipt message; malformed gate.json fails closed too.
        gate_cfg.write_text('{"require_e2e_receipt": false}\n')
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qam', 'try to disable e2e in driver PR'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        flip_head = f.head()
        f.set_github()
        f.record_all()
        self.assertEqual(f.gate('record', 'canary', env=canary_env).returncode, 0)
        chk_bypass = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_bypass.returncode, 1, chk_bypass.stdout + chk_bypass.stderr)
        checks_bypass = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_bypass.stdout)['checks']}
        self.assertEqual(
            checks_bypass['e2e'],
            ('FAIL', f'no real-run e2e receipt on {flip_head[:12]} (PR touches 1 skills/full-send/driver/ file(s)); '
                     'run `gate record e2e --run-dir <dir>` after the last commit'),
        )

        gate_cfg.write_text('{"require_e2e_receipt": "yes"}\n')
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qam', 'malformed gate.json'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        bad_head = f.head()
        f.set_github()
        chk_badcfg = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_badcfg.returncode, 1, chk_badcfg.stdout + chk_badcfg.stderr)
        checks_badcfg = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_badcfg.stdout)['checks']}
        self.assertEqual(
            checks_badcfg['e2e'],
            ('FAIL', f'skills/full-send/gate.json at {bad_head[:12]}: require_e2e_receipt must be a boolean'),
        )

        subprocess.run(['git', '-C', str(f.work), 'rm', '-q', 'skills/full-send/gate.json'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qm', 'delete gate.json in driver PR'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        del_head = f.head()
        f.set_github()
        chk_delcfg = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_delcfg.returncode, 1, chk_delcfg.stdout + chk_delcfg.stderr)
        checks_delcfg = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_delcfg.stdout)['checks']}
        self.assertEqual(
            checks_delcfg['e2e'],
            ('FAIL', f'no real-run e2e receipt on {del_head[:12]} (PR touches 1 skills/full-send/driver/ file(s)); '
                     'run `gate record e2e --run-dir <dir>` after the last commit'),
        )

        # Reset back to driver_commit so we test real Proof-6 fixture verification modes cleanly.
        subprocess.run(['git', '-C', str(f.work), 'reset', '--hard', '-q', driver_commit], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        f.set_github()
        f.record_all()
        self.assertEqual(f.gate('record', 'canary', env=canary_env).returncode, 0)

        # Create a detached frozen driver clone at driver_commit (just like sprint-frozen-tstack-p6).
        frozen = f.root / 'frozen-driver-p6'
        subprocess.run(['git', 'clone', '-q', str(f.work), str(frozen)], check=True)
        subprocess.run(['git', '-C', str(frozen), 'checkout', '-q', '--detach', driver_commit], check=True)
        launch_ts = (datetime.now(timezone.utc) + timedelta(seconds=5)).strftime('%Y-%m-%dT%H:%M:%S.%fZ')

        def renumber(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
            for idx, e in enumerate(entries, start=1):
                e['seq'] = idx
            return entries

        def drop_type(etype: str, stage: str | None = None):
            def _mut(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
                return renumber([
                    e for e in entries
                    if not (e['type'] == etype and (stage is None or e['stage'] == stage))
                ])
            return _mut

        def strip_to_short(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
            keep = [
                e for e in entries
                if e['type'] in ('run_created', 'pr_recorded', 'gate_receipts_recorded', 'merge_progress', 'merge_recorded')
                or (e['type'] == 'transition_completed' and e['stage'] == 'merge')
            ]
            return renumber(keep)

        def set_merge_field(key: str, value: Any):
            def _mut(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
                for e in entries:
                    if e['type'] == 'merge_recorded':
                        e['payload'][key] = value
                return entries
            return _mut

        def dup_merge(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
            m = next(e for e in entries if e['type'] == 'merge_recorded')
            idx = entries.index(m)
            entries.insert(idx + 1, {
                'seq': 0, 'ts': m['ts'], 'runId': m['runId'], 'type': 'run_failed',
                'stage': 'merge', 'transitionId': f'{m["runId"]}:merge:failed', 'payload': {'error': 'hidden'},
            })
            entries.insert(idx + 2, dict(m))
            return renumber(entries)

        def fail_after_merge(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
            m = next(e for e in entries if e['type'] == 'merge_recorded')
            entries.append({
                'seq': 0, 'ts': m['ts'], 'runId': m['runId'], 'type': 'run_failed',
                'stage': 'report', 'transitionId': f'{m["runId"]}:report:failed', 'payload': {'error': 'late'},
            })
            return renumber(entries)

        def break_seq(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
            entries[5]['seq'] = 999
            return entries

        def mark_dirty_journal(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
            entries[0]['payload']['driverCommitSha'] = driver_commit
            entries[0]['payload']['driverDirty'] = True
            return entries

        # 6. Refusal matrix: assert EXACT exit code and EXACT stderr diagnostic for every shortcut.
        run_id = 'fs-20261205-102247-46eb0f62'
        missing_snap_dir = f.root / 'bad_missing_lock_snap'
        refusal_cases: list[tuple[str, dict[str, Any], int, str]] = [
            ('no_merge', dict(mutate_entries=drop_type('merge_recorded')), 1,
             f'gate: e2e run {run_id} did not reach merge_recorded'),
            ('short_journal', dict(mutate_entries=strip_to_short), 1,
             f'gate: e2e run {run_id} missing completed prior pipeline stage(s) before merge_recorded: '
             'intake, preflight, key, build, proof, grade, sweep, integrity, review, pr, ci_wait'),
            ('external_flag', dict(mutate_entries=set_merge_field('externalMerge', True)), 1,
             'gate: e2e journal merge_recorded was an external merge, not merged by the fullsend driver'),
            ('external_method', dict(mutate_entries=set_merge_field('method', 'external')), 1,
             "gate: e2e journal merge_recorded has invalid merge method 'external' "
             '(must be one of merge, squash, rebase; external merges are rejected)'),
            ('dup_merge', dict(mutate_entries=dup_merge), 1,
             f'gate: e2e run {run_id} has 2 merge_recorded entries (expected exactly 1)'),
            ('no_pr_rec', dict(mutate_entries=drop_type('pr_recorded')), 1,
             f'gate: e2e run {run_id} missing matching pr_recorded before merge_recorded'),
            ('no_ci_green', dict(mutate_entries=drop_type('ci_check_recorded')), 1,
             f'gate: e2e run {run_id} missing matching green ci_check_recorded for ac3143257f5f before merge_recorded'),
            ('no_gate_rec', dict(mutate_entries=drop_type('gate_receipts_recorded')), 1,
             f'gate: e2e run {run_id} missing matching gate_receipts_recorded for ac3143257f5f before merge_recorded'),
            ('no_dispatch', dict(mutate_entries=drop_type('merge_progress')), 1,
             f'gate: e2e run {run_id} missing matching merge_progress(merge_dispatched) before merge_recorded'),
            ('no_merge_done', dict(mutate_entries=drop_type('transition_completed', 'merge')), 1,
             f'gate: e2e run {run_id} missing matching transition_completed(merge) after merge_recorded'),
            ('failed_after', dict(mutate_entries=fail_after_merge), 1,
             f'gate: e2e run {run_id} recorded run_failed after merge_recorded'),
            ('same_merge_sha', dict(mutate_entries=set_merge_field('mergeCommitSha', '9f483e01977e512b4659db2afdae831c8110465e')), 1,
             'gate: e2e journal merge_recorded has invalid mergeCommitSha'),
            ('bad_seq', dict(mutate_entries=break_seq), 2,
             'gate: e2e journal seq discontinuity at line 6: got 999'),
            ('missing_lock_snap', dict(include_lock_snapshot=False), 1,
             f'gate: e2e run dir is missing required lock.json snapshot in lockPath mode: {(missing_snap_dir / "lock.json").resolve()}'),
            ('lock_mismatch', dict(lock_bytes_override=b'{"version": 999}\n'), 1,
             f'gate: e2e run lock.json snapshot disagrees with frozen driver commit {driver_commit[:12]}'),
            ('dirty_journal', dict(mutate_entries=mark_dirty_journal), 1,
             'gate: e2e run started from a dirty driver checkout'),
        ]
        for label, kwargs, expected_rc, expected_err in refusal_cases:
            bad_dir = self._materialize_proof6_run(
                f.root / f'bad_{label}',
                driver_repo=frozen,
                run_created_ts=launch_ts,
                **kwargs,
            )
            proc = f.gate('record', 'e2e', '--run-dir', str(bad_dir))
            self.assertEqual(proc.returncode, expected_rc, f'{label}: rc={proc.returncode} stderr={proc.stderr}')
            self.assertEqual(proc.stderr.strip(), expected_err, f'{label}: {proc.stderr}')

        # Non-detached (branch) checkout in lockPath mode is refused with exact exit code & diagnostic.
        branch_clone = f.root / 'branch-driver'
        subprocess.run(['git', 'clone', '-q', str(f.work), str(branch_clone)], check=True)
        branch_dir = self._materialize_proof6_run(
            f.root / 'bad_branch_clone',
            driver_repo=branch_clone,
            run_created_ts=launch_ts,
        )
        proc_branch = f.gate('record', 'e2e', '--run-dir', str(branch_dir))
        self.assertEqual(proc_branch.returncode, 1, proc_branch.stderr)
        self.assertEqual(
            proc_branch.stderr.strip(),
            f'gate: driver checkout at {branch_clone.resolve()} is on a mutable branch; lockPath fallback requires a detached frozen checkout',
        )

        # Checkout retargeted AFTER run_created.ts (even with identical lock.json!) is refused.
        early_ts = (datetime.now(timezone.utc) - timedelta(seconds=60)).strftime('%Y-%m-%dT%H:%M:%S.%fZ')
        retarget_dir = self._materialize_proof6_run(
            f.root / 'bad_retarget',
            driver_repo=frozen,
            run_created_ts=early_ts,
        )
        proc_retarget = f.gate('record', 'e2e', '--run-dir', str(retarget_dir))
        self.assertEqual(proc_retarget.returncode, 1, proc_retarget.stderr)
        self.assertEqual(
            proc_retarget.stderr.strip(),
            f'gate: frozen driver checkout at {frozen.resolve()} moved to {driver_commit[:12]} after run_created '
            '(reflog/commit timestamp exceeds run launch time)',
        )

        # Dirty frozen checkout is refused.
        (frozen / 'skills' / 'full-send' / 'driver' / 'driver.ts').write_text('export const v = 999;\n')
        dirty_dir = self._materialize_proof6_run(f.root / 'bad_dirty_frozen', driver_repo=frozen, run_created_ts=launch_ts)
        proc_dirty = f.gate('record', 'e2e', '--run-dir', str(dirty_dir))
        self.assertEqual(proc_dirty.returncode, 1, proc_dirty.stderr)
        self.assertEqual(
            proc_dirty.stderr.strip(),
            f'gate: frozen driver checkout at {frozen.resolve()} has uncommitted changes under skills/full-send/',
        )
        subprocess.run(['git', '-C', str(frozen), 'checkout', '--', 'skills/full-send/driver/driver.ts'], check=True)

        # 7. Exact tree match via the real 176-line Proof-6 fixture passes; pin both tree IDs independently via git.
        good_p6 = self._materialize_proof6_run(f.root / 'proof6_ok', driver_repo=frozen, run_created_ts=launch_ts)
        expected_driver_tree = subprocess.run(
            ['git', '-C', str(f.work), 'rev-parse', f'{driver_commit}:skills/full-send'],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
        rec_exact = f.gate('record', 'e2e', '--run-dir', str(good_p6))
        self.assertEqual(rec_exact.returncode, 0, rec_exact.stdout + rec_exact.stderr)
        chk_exact = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_exact.returncode, 0, chk_exact.stdout + chk_exact.stderr)
        checks_exact = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_exact.stdout)['checks']}
        self.assertEqual(
            checks_exact['e2e'],
            ('PASS', f'verified {run_id} (BrettHamlin/trial-proof-tally-20261204#7 '
                     f'merged cca96df45fd8, exact_tree) on {driver_commit[:12]}'),
        )
        receipts_exact = [json.loads(l) for l in (f.work / '.git' / 'tstack-gate' / 'feature' / 'receipts.jsonl').read_text().splitlines()]
        e2e_rec_exact = [r for r in receipts_exact if r['kind'] == 'e2e'][-1]
        self.assertEqual(e2e_rec_exact['match_mode'], 'exact_tree')
        self.assertIsNone(e2e_rec_exact['tree_mismatch_reason'])
        self.assertEqual(e2e_rec_exact['driver_commit_sha'], driver_commit)
        self.assertEqual(e2e_rec_exact['driver_tree_sha'], expected_driver_tree)
        self.assertEqual(e2e_rec_exact['head_tree_sha'], expected_driver_tree)
        self.assertEqual(e2e_rec_exact['merge_commit_sha'], 'cca96df45fd868bd3e06feff7491b35f755c04cb')

        # 8. Tampering with or removing journal.jsonl AFTER recording fails `gate check` live single-read verification!
        saved_journal = (good_p6 / 'journal.jsonl').read_bytes()
        (good_p6 / 'journal.jsonl').write_bytes(saved_journal + b'{"tampered":true}\n')
        chk_tamper = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_tamper.returncode, 1, chk_tamper.stdout + chk_tamper.stderr)
        checks_tamper = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_tamper.stdout)['checks']}
        self.assertEqual(
            checks_tamper['e2e'],
            ('FAIL', f'e2e receipt journal.jsonl changed since receipt was recorded: {(good_p6 / "journal.jsonl").resolve()}'),
        )

        (good_p6 / 'journal.jsonl').unlink()
        chk_removed = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_removed.returncode, 1, chk_removed.stdout + chk_removed.stderr)
        checks_removed = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_removed.stdout)['checks']}
        self.assertEqual(
            checks_removed['e2e'],
            ('FAIL', f'e2e run dir is missing journal.jsonl: {(good_p6 / "journal.jsonl").resolve()}'),
        )
        (good_p6 / 'journal.jsonl').write_bytes(saved_journal)

        # 9. Non-driver edit under skills/full-send/ changes skills/full-send/ tree, but frozen commit
        #    is an ancestor with ZERO skills/full-send/driver/ changes -> frozen_commit_ancestor passes!
        (f.work / 'skills' / 'full-send' / 'SKILL.md').write_text('# updated docs\n')
        subprocess.run(['git', '-C', str(f.work), 'add', 'skills/full-send/SKILL.md'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qm', 'update SKILL.md only'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        anc_head = f.head()
        expected_anc_head_tree = subprocess.run(
            ['git', '-C', str(f.work), 'rev-parse', f'{anc_head}:skills/full-send'],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
        self.assertNotEqual(expected_driver_tree, expected_anc_head_tree)
        f.set_github()
        f.record_all()
        self.assertEqual(f.gate('record', 'canary', env=canary_env).returncode, 0)
        rec_anc = f.gate('record', 'e2e', '--run-dir', str(good_p6))
        self.assertEqual(rec_anc.returncode, 0, rec_anc.stdout + rec_anc.stderr)
        chk_anc = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json')
        self.assertEqual(chk_anc.returncode, 0, chk_anc.stdout + chk_anc.stderr)
        checks_anc = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_anc.stdout)['checks']}
        self.assertEqual(
            checks_anc['e2e'],
            ('PASS', f'verified {run_id} (BrettHamlin/trial-proof-tally-20261204#7 '
                     f'merged cca96df45fd8, frozen_commit_ancestor) on {anc_head[:12]}'),
        )
        receipts_anc = [json.loads(l) for l in (f.work / '.git' / 'tstack-gate' / 'feature' / 'receipts.jsonl').read_text().splitlines()]
        e2e_rec_anc = [r for r in receipts_anc if r['kind'] == 'e2e'][-1]
        self.assertEqual(e2e_rec_anc['match_mode'], 'frozen_commit_ancestor')
        self.assertEqual(
            e2e_rec_anc['tree_mismatch_reason'],
            f'skills/full-send/ tree differed ({expected_driver_tree[:12]} vs {expected_anc_head_tree[:12]}) '
            'due to non-driver changes (skills/full-send/SKILL.md); verified frozen driver commit '
            f'{driver_commit[:12]} is an ancestor of {anc_head[:12]} with no skills/full-send/driver/ changes since',
        )
        self.assertEqual(e2e_rec_anc['driver_tree_sha'], expected_driver_tree)
        self.assertEqual(e2e_rec_anc['head_tree_sha'], expected_anc_head_tree)
        self.assertEqual(e2e_rec_anc['driver_commit_sha'], driver_commit)

        merge_ok = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--method', 'merge')
        self.assertEqual(merge_ok.returncode, 0, merge_ok.stdout + merge_ok.stderr)
        merge_args = (f.gh_dir / 'merged.txt').read_text().split()
        self.assertEqual(
            merge_args,
            ['pr', 'merge', '7', '-R', 'owner/app', '--merge', '--match-head-commit', anc_head],
        )

        # 10. Any driver file change after frozen commit -> Proof-6 run is STALE and refused with exact diagnostic!
        (driver_dir / 'driver.ts').write_text('export const v = 3;\n')
        subprocess.run(['git', '-C', str(f.work), 'commit', '-qam', 'modify driver after proof6'], check=True)
        subprocess.run(['git', '-C', str(f.work), 'push', '-qf', 'origin', 'feature'], check=True)
        stale_head = f.head()
        rec_stale = f.gate('record', 'e2e', '--run-dir', str(good_p6))
        self.assertEqual(rec_stale.returncode, 1, rec_stale.stdout + rec_stale.stderr)
        self.assertEqual(
            rec_stale.stderr.strip(),
            f'gate: e2e run frozen at {driver_commit[:12]} is stale: 1 file(s) under skills/full-send/driver/ '
            f'changed before HEAD {stale_head[:12]} (skills/full-send/driver/driver.ts)',
        )

    # -- test budget & bug-fix tests (Option 4) ------------------------------------------------
    def _record_graded_ak(self, f: Fixture, rules: list[str], *, digest: str | None = None,
                          inputs_rules: list[str] | None = None, expect_ok: bool = True) -> tuple[dict[str, str], subprocess.CompletedProcess]:
        head = f.head()
        key_digest = digest or hashlib.sha256(','.join(sorted(rules)).encode()).hexdigest()
        fake_kt = f.root / f'fake_kt_budget_{key_digest[:10]}_{head[:8]}.py'
        fake_kt.write_text(
            'import json, sys\n'
            f'print(json.dumps({{"accepted": True, "commit_sha": {head!r}, '
            f'"inputs_sha256": {key_digest!r}, "failing_rules": [], "attempt": 1, "canary_leaked": False}}))\n'
        )
        inputs_file = f.root / f'budget_inputs_{key_digest[:10]}.json'
        cases = [{'layer': 'core', 'rule': r, 'input': {'i': idx}} for idx, r in enumerate(inputs_rules if inputs_rules is not None else rules)]
        inputs_file.write_text(json.dumps({'cases': cases}) + '\n')
        env = f.env()
        env['TSTACK_ANSWER_KEY_TOOL'] = str(fake_kt)
        proc = f.gate(
            'record', 'answer-key', '--grade-mode', 'oracle-grade',
            '--oracle-a', 'echo oa', '--model-a', 'gpt-6.2-sol',
            '--oracle-b', 'echo ob', '--model-b', 'gemini-4-neon',
            '--runner', 'echo cand', '--inputs', str(inputs_file),
            '--require-rules', ','.join(rules),
            env=env,
        )
        if expect_ok:
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return env, proc

    def _record_graded_all(self, f: Fixture, rules: list[str]) -> dict[str, str]:
        pr = json.loads((f.gh_dir / 'pr.json').read_text())
        base = pr['baseRefName']
        base_oid = pr.get('baseRefOid')
        reviewed_base = git(f.work, 'merge-base', 'HEAD', base_oid) if base_oid else f.base()
        for step in (
            ('record', 'proof', '--', sys.executable, '-m', 'unittest', '-q', 'test_app'),
            ('record', 'sweep', '--skip-reason', 'test budget fixture'),
            ('record', 'integrity', '--base', base, '--judge-model', 'gpt-6.2-sol',
             '--author-model', 'claude-opus-5-5', '--rulings', str(f.rulings())),
            ('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
             '--verdict', 'APPROVE', '--rounds', '1',
             '--reviewed-base', reviewed_base, '--reviewed-head', f.head()),
        ):
            proc = f.gate(*step)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        env, _ = self._record_graded_ak(f, rules)
        return env

    def test_test_budget_enforces_sml_tiers_and_journey_cap(self) -> None:
        # S (1-3 rules) = 1 journey + 1 test; M (4-7) = 1 + 2; L (8+) = 1 + 4 (the cap).
        f = self.world()
        # Add 1 Rust journey + 2 Python tests + 1 TS decoy (counts 0) + GeneratedJourneys.swift adapter (counts 0).
        (f.work / 'crates' / 'app' / 'tests').mkdir(parents=True, exist_ok=True)
        (f.work / 'crates' / 'app' / 'tests' / 'journeys.rs').write_text(
            '#[test]\nfn user_journey_one() {}\n'
        )
        (f.work / 'Targets' / 'AppVerifyUITests').mkdir(parents=True, exist_ok=True)
        (f.work / 'Targets' / 'AppVerifyUITests' / 'GeneratedJourneys.swift').write_text(
            'final class GeneratedJourneys { func testWrappedJourney() {} }\n'
        )
        (f.work / 'test_app.py').write_text(
            'import unittest\nfrom app import add\n\n\nclass T(unittest.TestCase):\n'
            '    def test_add(self) -> None:\n        self.assertEqual(add(1, 2), 3)\n'
            '    def test_feat_one(self):\n        self.assertEqual(add(2, 3), 5)\n'
            '    def test_feat_two(self):\n        self.assertEqual(add(3, 4), 7)\n\n\n'
            "if __name__ == '__main__':\n    unittest.main()\n"
        )
        (f.work / 'decoy.test.ts').write_text(
            'const fixture = `test("not a real test", () => {})`;\n'
            'const re = /abc/;\n'
            'export const ok = re.test("abc") && fixture.length > 0;\n'
        )
        git(f.work, 'add', '.')
        git(f.work, 'commit', '-qm', 'add 1 journey and 2 tests')
        git(f.work, 'push', '-qf', 'origin', 'feature')
        f.set_github()
        f.record_all()

        # Tier S (3 rules -> cap 1 journey + 1 test): 1 journey + 2 tests MUST FAIL `test_budget` and block `gate merge`!
        s_digest = hashlib.sha256(b'tier-s-key').hexdigest()
        env, _ = self._record_graded_ak(f, ['R1', 'R2', 'R3'], digest=s_digest)
        # Re-recording the SAME key digest with a subset or inflated --require-rules MUST be refused!
        _, mismatch_subset = self._record_graded_ak(
            f, ['R1', 'R2'], digest=hashlib.sha256(b'subset-key').hexdigest(),
            inputs_rules=['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'], expect_ok=False,
        )
        self.assertEqual(mismatch_subset.returncode, 1, mismatch_subset.stdout + mismatch_subset.stderr)
        self.assertIn('does not match the exact rule set', mismatch_subset.stderr)
        _, mutate_same_key = self._record_graded_ak(
            f, ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'], digest=s_digest,
            inputs_rules=[], expect_ok=False,
        )
        self.assertEqual(mutate_same_key.returncode, 1, mutate_same_key.stdout + mutate_same_key.stderr)
        self.assertIn('cannot change locked rule set for key', mutate_same_key.stderr)

        chk_s = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env)
        checks_s = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_s.stdout)['checks']}
        self.assertEqual(chk_s.returncode, 1, checks_s)
        self.assertEqual(checks_s['test_budget'][0], 'FAIL', checks_s)
        self.assertIn('over test budget for tier S (3 rule(s), cap 1 journey + 1 test(s))', checks_s['test_budget'][1])
        self.assertIn('tests 2 > 1', checks_s['test_budget'][1])
        self.assertIn('test_app.py::T.test_feat_one', checks_s['test_budget'][1])
        self.assertIn('test_app.py::T.test_feat_two', checks_s['test_budget'][1])
        self.assertNotIn('decoy.test.ts', checks_s['test_budget'][1])
        self.assertNotIn('GeneratedJourneys.swift', checks_s['test_budget'][1])
        self.assertNotIn('test_add', checks_s['test_budget'][1])
        merge_blocked = f.gate('merge', '--repo', 'owner/app', '--pr', '7', '--method', 'merge', env=env)
        self.assertEqual(merge_blocked.returncode, 1, merge_blocked.stdout + merge_blocked.stderr)

        # Tier M (4 rules -> cap 1 journey + 2 tests): same 1 journey + 2 tests MUST PASS!
        env_m, _ = self._record_graded_ak(f, ['R1', 'R2', 'R3', 'R4'])
        chk_m = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env_m)
        checks_m = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_m.stdout)['checks']}
        self.assertEqual(chk_m.returncode, 0, checks_m)
        self.assertEqual(
            checks_m['test_budget'],
            ('PASS', 'tier M (4 rule(s), cap 1 journey + 2 test(s)): added 1 journey(s) + 2 test(s)'),
        )

        # Top-level JSON array inputs (valid keytool format) with 8 rules MUST reject a 1-rule --require-rules subset!
        arr_inputs = f.root / 'array_inputs.json'
        arr_inputs.write_text(json.dumps([{'layer': 'core', 'rule': f'R{i}', 'input': {'i': i}} for i in range(1, 9)]) + '\n')
        fake_kt_arr = f.root / 'fake_kt_arr.py'
        fake_kt_arr.write_text(
            'import json\n'
            f'print(json.dumps({{"accepted": True, "commit_sha": {f.head()!r}, '
            '"inputs_sha256": "e" * 64, "failing_rules": [], "attempt": 1, "canary_leaked": False}))\n'
        )
        arr_env = {**f.env(), 'TSTACK_ANSWER_KEY_TOOL': str(fake_kt_arr)}
        bad_arr = f.gate(
            'record', 'answer-key', '--grade-mode', 'oracle-grade',
            '--oracle-a', 'echo oa', '--model-a', 'gpt-6.2-sol',
            '--oracle-b', 'echo ob', '--model-b', 'gemini-4-neon',
            '--runner', 'echo cand', '--inputs', str(arr_inputs),
            '--require-rules', 'R1',
            env=arr_env,
        )
        self.assertEqual(bad_arr.returncode, 1, bad_arr.stdout + bad_arr.stderr)
        self.assertIn('does not match the exact rule set', bad_arr.stderr)

        # Add 3 more TS tests covering @effect/vitest `it.effect(...)`, aliased imports, a >4-hop modifier alias chain,
        # and namespace imports `import * as spec from "bun:test"; spec.test(...)` (total 1 journey + 5 tests) ->
        # exceeds Tier L (1 + 4)!
        (f.work / 'extra.test.ts').write_text(
            'import { it as effIt, test as aliasedTest } from "@effect/vitest";\n'
            'import * as spec from "bun:test";\n'
            'const a1 = aliasedTest.concurrent;\n'
            'const a2 = a1;\n'
            'const a3 = a2;\n'
            'const a4 = a3;\n'
            'const a5 = a4;\n'
            'a5("ts aliased one", () => {});\n'
            'effIt.effect("ts effect two", () => {});\n'
            'spec.test("ts ns three", () => {});\n'
        )
        git(f.work, 'add', 'extra.test.ts')
        git(f.work, 'commit', '-qm', 'add 3 more ts tests including aliases and namespace import')
        git(f.work, 'push', '-qf', 'origin', 'feature')
        f.set_github()
        env_l = self._record_graded_all(f, [f'R{i}' for i in range(1, 10)])
        chk_l_over = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env_l)
        checks_l_over = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_l_over.stdout)['checks']}
        self.assertEqual(chk_l_over.returncode, 1, checks_l_over)
        self.assertEqual(checks_l_over['test_budget'][0], 'FAIL', checks_l_over)
        self.assertIn('over test budget for tier L (9 rule(s), cap 1 journey + 4 test(s))', checks_l_over['test_budget'][1])
        self.assertIn('tests 5 > 4', checks_l_over['test_budget'][1])
        self.assertIn('extra.test.ts::ts aliased one', checks_l_over['test_budget'][1])
        self.assertIn('extra.test.ts::ts ns three', checks_l_over['test_budget'][1])

        # Generator redraw uses keytool's pinned UTC environment and UTF-8 pipe decoding even when the caller
        # has TZ=America/New_York, LC_ALL=C, and PYTHONUTF8=0 with unescaped non-ASCII UTF-8 JSON output.
        tz_gen = f.root / 'tz_gen.py'
        tz_gen.write_text(
            'import json, os, sys\n'
            'sys.stdout.buffer.write((json.dumps({"cases": [{"layer": "core", "rule": "R1", '
            '"input": {"tz": os.environ.get("TZ", ""), "sym": "\\u96ea"}}]}, ensure_ascii=False) + "\\n").encode("utf-8"))\n'
        )
        tz_kt = f.root / 'tz_kt.py'
        tz_kt.write_text(
            f'#!{sys.executable}\nimport hashlib, json, os, shlex, subprocess, sys\n'
            'args = sys.argv[1:]\n'
            'gen = args[args.index("--input-gen") + 1]\n'
            'env = dict(os.environ); env["TZ"] = "UTC"; env["PYTHONUTF8"] = "1"\n'
            'raw = subprocess.check_output([*shlex.split(gen), "--seed", "s1", "--attempt", "1"], env=env)\n'
            'drawn = json.loads(raw.decode("utf-8"))\n'
            'canon = lambda o: json.dumps(o, sort_keys=True, separators=(",", ":"))\n'
            'digest = hashlib.sha256(canon(sorted([(c["layer"], c["rule"], canon(c["input"])) for c in drawn["cases"]])).encode()).hexdigest()\n'
            f'print(json.dumps({{"accepted": True, "commit_sha": {f.head()!r}, "draw_seed": "s1", "attempt": 1, "inputs_sha256": digest, "failing_rules": []}}))\n'
        )
        tz_kt.chmod(0o755)
        tz_env = {**f.env(), 'TZ': 'America/New_York', 'LC_ALL': 'C', 'PYTHONUTF8': '0', 'TSTACK_ANSWER_KEY_TOOL': str(tz_kt)}
        tz_rec = f.gate(
            'record', 'answer-key', '--grade-mode', 'oracle-grade',
            '--oracle-a', 'echo oa', '--model-a', 'gpt-6.2-sol',
            '--oracle-b', 'echo ob', '--model-b', 'gemini-4-neon',
            '--runner', 'echo cand', '--input-gen', f'{sys.executable} {tz_gen}',
            '--require-rules', 'R1',
            env=tz_env,
        )
        self.assertEqual(tz_rec.returncode, 0, tz_rec.stdout + tz_rec.stderr)

        # Pure rename of existing test_app.py (keeping its existing test_add intact while putting the 2 new Python tests
        # in test_new.py, plus 2 in extra.test.ts -> 4 total) must NOT double-charge test_add;
        # adding a 2nd journey still FAILS the journey cap (2 > 1) even on Tier L!
        (f.work / 'test_app.py').write_text(
            'import unittest\nfrom app import add\n\n\nclass T(unittest.TestCase):\n'
            '    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n\n\n'
            "if __name__ == '__main__':\n    unittest.main()\n"
        )
        (f.work / 'test_new.py').write_text(
            'import unittest\nfrom app import add\n\n\nclass N(unittest.TestCase):\n'
            '    def test_feat_one(self):\n        self.assertEqual(add(2, 3), 5)\n'
            '    def test_feat_two(self):\n        self.assertEqual(add(3, 4), 7)\n'
        )
        (f.work / 'extra.test.ts').write_text('test("ts one", () => {});\ntest("ts two", () => {});\n')
        (f.work / 'crates' / 'app' / 'tests' / 'journeys.rs').write_text(
            '#[test]\nfn user_journey_one() {}\n#[test]\nfn user_journey_two() {}\n'
        )
        git(f.work, 'mv', 'test_app.py', 'test_app_renamed.py')
        git(f.work, 'add', '.')
        git(f.work, 'commit', '-qm', 'rename test file, 2 journeys and 4 tests')
        git(f.work, 'push', '-qf', 'origin', 'feature')
        f.set_github()
        # Update proof command for renamed file
        pr = json.loads((f.gh_dir / 'pr.json').read_text())
        reviewed_base = git(f.work, 'merge-base', 'HEAD', pr['baseRefOid'])
        for step in (
            ('record', 'proof', '--', sys.executable, '-m', 'unittest', '-q', 'test_app_renamed'),
            ('record', 'sweep', '--skip-reason', 'test budget fixture'),
            ('record', 'integrity', '--base', 'main', '--judge-model', 'gpt-6.2-sol',
             '--author-model', 'claude-opus-5-5', '--rulings', str(f.rulings())),
            ('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
             '--verdict', 'APPROVE', '--rounds', '1',
             '--reviewed-base', reviewed_base, '--reviewed-head', f.head()),
        ):
            self.assertEqual(f.gate(*step).returncode, 0)
        env_l2, _ = self._record_graded_ak(f, [f'R{i}' for i in range(1, 10)])
        chk_j = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env_l2)
        checks_j = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_j.stdout)['checks']}
        self.assertEqual(chk_j.returncode, 1, checks_j)
        self.assertEqual(checks_j['test_budget'][0], 'FAIL', checks_j)
        self.assertIn('journeys 2 > 1', checks_j['test_budget'][1])
        self.assertNotIn('tests 5 > 4', checks_j['test_budget'][1])

    def test_bugfix_test_outside_budget_verified_mechanically_fail_on_base_pass_on_head(self) -> None:
        # Feature PR on Tier S (2 rules -> cap 1 journey + 1 test) adds:
        # - 1 feature test (passes on base AND head — NOT a bug fix)
        # - 1 real bug-fix test (fails on base, passes on head)
        f = self.world()
        # First commit on feature creates an ancestor commit (`stack`) so we can later retarget the PR base
        # while keeping HEAD 100% FIXED to test stale bugfix-test receipt detection.
        (f.work / 'notes.txt').write_text('ancestor commit\n')
        git(f.work, 'add', 'notes.txt')
        git(f.work, 'commit', '-qm', 'intermediate stack commit')
        stack_sha = f.head()
        git(f.work, 'branch', 'stack', stack_sha)
        git(f.work, 'push', '-q', 'origin', 'stack')

        (f.work / 'app.py').write_text(
            'def add(a, b):\n'
            '    if a is None or b is None:\n'
            '        raise ValueError("none not allowed")\n'
            '    return b + a\n'
        )
        (f.work / 'test_app.py').write_text(
            'import unittest\nfrom app import add\n\n\nclass T(unittest.TestCase):\n'
            '    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n'
            '    def test_feature_commutes(self):\n        self.assertEqual(add(4, 5), 9)\n'
            '    def test_bugfix_rejects_none(self):\n'
            '        with self.assertRaises(ValueError):\n            add(None, 1)\n\n\n'
            'class Other(unittest.TestCase):\n'
            '    def test_feature_commutes(self):\n'
            '        with self.assertRaises(ValueError):\n            add(None, 2)\n\n\n'
            "if __name__ == '__main__':\n    unittest.main()\n"
        )
        git(f.work, 'commit', '-qam', 'fix none bug and add tests')
        git(f.work, 'push', '-qf', 'origin', 'feature')
        f.set_github()
        f.record_all()
        env, _ = self._record_graded_ak(f, ['R1', 'R2'])

        # Before verifying bugfix-test, 3 added tests exceed Tier S cap (1 + 1).
        chk_before = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env)
        checks_before = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_before.stdout)['checks']}
        self.assertEqual(chk_before.returncode, 1, checks_before)
        self.assertEqual(checks_before['test_budget'][0], 'FAIL', checks_before)

        # 1. A test that PASSES on base MUST be refused!
        bad_pass_base = f.gate(
            'record', 'bugfix-test', '--test', 'test_app.py::T.test_feature_commutes', '--',
            sys.executable, '-m', 'unittest', '-v', 'test_app.T.test_feature_commutes',
            env=env,
        )
        self.assertEqual(bad_pass_base.returncode, 1, bad_pass_base.stdout + bad_pass_base.stderr)
        self.assertIn('PASSED on base', bad_pass_base.stderr)

        # 2. Same-method-name failure in a DIFFERENT class (`Other.test_feature_commutes` fails while
        #    `T.test_feature_commutes` passes) MUST NOT exempt `T.test_feature_commutes`!
        bad_same_leaf = f.gate(
            'record', 'bugfix-test', '--test', 'test_app.py::T.test_feature_commutes', '--',
            sys.executable, '-m', 'unittest', '-v',
            'test_app.T.test_feature_commutes', 'test_app.Other.test_feature_commutes',
            env=env,
        )
        self.assertEqual(bad_same_leaf.returncode, 1, bad_same_leaf.stdout + bad_same_leaf.stderr)
        self.assertIn('PASSED', bad_same_leaf.stderr)

        # 3. Non-verbose / no runner proof (even if exit 1 on base and exit 0 on head) MUST be refused!
        bad_no_proof = f.gate(
            'record', 'bugfix-test', '--test', 'test_app.py::T.test_bugfix_rejects_none', '--',
            sys.executable, '-m', 'unittest', 'test_app.T.test_bugfix_rejects_none',
            env=env,
        )
        self.assertEqual(bad_no_proof.returncode, 1, bad_no_proof.stdout + bad_no_proof.stderr)
        self.assertIn('did not prove test', bad_no_proof.stderr)

        # 4. Untargeted command when multiple tests were added in the same file MUST be refused!
        bad_untargeted = f.gate(
            'record', 'bugfix-test', '--test', 'test_app.py::T.test_feature_commutes', '--',
            sys.executable, '-m', 'unittest', '-v', 'test_app',
            env=env,
        )
        self.assertEqual(bad_untargeted.returncode, 2, bad_untargeted.stdout + bad_untargeted.stderr)
        self.assertIn('must target', bad_untargeted.stderr)

        # 5. Rust #[cfg(test)] splice preserves base production items BOTH before and after #[cfg(test)],
        #    moves preceding outer attributes (`#[cfg(feature = "extra")]`) with the test block instead of
        #    gating `pub fn after()`, and keeps nested `mod feature { ... }` intact!
        loader = importlib.machinery.SourceFileLoader('gate_mod_splice', str(GATE))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        assert spec is not None
        gate_mod = importlib.util.module_from_spec(spec)
        loader.exec_module(gate_mod)
        base_rs = (
            'mod feature {\n'
            '    fn value() -> i32 { 1 }\n'
            '    #[cfg(feature = "extra")]\n'
            '    #[cfg(test)]\n'
            '    mod tests { use super::value; #[test] fn old() { assert_eq!(value(), 1); } }\n'
            '    pub fn after() -> i32 { 2 }\n'
            '}\n'
        )
        head_rs = (
            'mod feature {\n'
            '    fn value() -> i32 { 99 }\n'
            '    #[cfg(feature = "extra")]\n'
            '    #[cfg(test)]\n'
            '    mod tests { use super::value; #[test] fn old() {} #[test] fn bug() { assert_eq!(value(), 99); } }\n'
            '    pub fn after() -> i32 { 999 }\n'
            '}\n'
        )
        spliced = gate_mod._splice_rust_cfg_test(base_rs, head_rs)
        self.assertIsNotNone(spliced)
        expected_spliced = (
            'mod feature { fn value() -> i32 { 1 } pub fn after() -> i32 { 2 } '
            '#[cfg(feature = "extra")] #[cfg(test)] '
            'mod tests { use super::value; #[test] fn old() {} #[test] fn bug() { assert_eq!(value(), 99); } } }'
        )
        self.assertEqual(' '.join(spliced.split()), expected_spliced)

        # Runner identity parser: strict path/package/suite/module identity across pytest, unittest discover,
        # Go packages, Bun suites/duplicates, and Cargo module/target headers.
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                b'other/test_math.py::TestMath::test_add FAILED [100%]\n',
                'tests/test_math.py', 'TestMath.test_add', 'fail',
            )
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                b'.tests/test_math.py::TestMath::test_add FAILED [100%]\n',
                'tests/test_math.py', 'TestMath.test_add', 'fail',
            )
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                b'tests/test_math.py::TestMath::test_add FAILED [100%]\n',
                'tests/test_math.py', 'TestMath.test_add', 'fail',
            )
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                b'test_feature_commutes (test_app.T) ... ok\n',
                'test_app.py', 'T.test_feature_commutes', 'pass',
            )
        )
        disc_cmd = [sys.executable, '-m', 'unittest', 'discover', '-s', 'tests', '-v']
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                b'test_add (test_math.TestMath) ... ok\n',
                'tests/test_math.py', 'TestMath.test_add', 'pass',
                command=disc_cmd,
            )
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                b'test_add (test_math.TestMath) ... ok\n',
                'other/test_math.py', 'TestMath.test_add', 'pass',
                command=disc_cmd,
            )
        )
        self.assertEqual(
            gate_mod._extract_python_tests(
                'from unittest import TestCase as Case\n'
                'class CommonCase(Case): pass\n'
                'Alias = CommonCase\n'
                'class Helper:\n    def testConnection(self): pass\n'
                'class Totals(Alias):\n    def testTotal(self): pass\n'
                'class TestTotals:\n    def testDiscount(self): pass\n'
            ),
            ['Totals.testTotal', 'TestTotals.testDiscount'],
        )
        # Function-local TestCase alias must NOT leak into module scope; rebinding to a plain class clears
        # TestCase status; bare annotations, zero-iteration loops, loop-break vs loop-else bindings, try->except
        # before later rebinding, qualified unittest.TestCase after leaf shadowing, and guarded `if` blocks work.
        self.assertEqual(
            gate_mod._extract_python_tests(
                'import unittest\n'
                'class LibraryBase: pass\n'
                'Case = unittest.TestCase\n'
                'Case = LibraryBase\n'
                'class Connection(Case):\n    def testA(self): pass\n    def testB(self): pass\n'
                'def helper():\n    Case = unittest.TestCase\n    return Case\n'
                'try:\n    from missing_mod import AcceleratedCase as FallbackCase\n'
                '    if True:\n        TryCase = unittest.TestCase\n        raise ValueError\n'
                '    TryCase = LibraryBase\n'
                'except (ImportError, ValueError):\n    FallbackCase = unittest.TestCase\n'
                '    class InExcept(TryCase):\n        def testInExcept(self): pass\n'
                'FallbackCase: type\n'
                'for _ in ():\n    FallbackCase = LibraryBase\n'
                'BreakCase = LibraryBase\n'
                'for _ in (1,):\n    BreakCase = unittest.TestCase\n    break\n'
                'else:\n    class NeverTc(BreakCase):\n        def testNever(self): pass\n'
                'ContCase = LibraryBase\n'
                'for _ in (1,):\n    ContCase = unittest.TestCase\n    continue\n'
                'else:\n    class LoopElse(ContCase):\n        def testLoopElse(self): pass\n'
                '    ContCase = LibraryBase\n'
                'class AfterLoopElse(ContCase):\n    def testAfterHelper(self): pass\n'
                'FinCase = LibraryBase\n'
                'for _ in (1,):\n    try:\n        continue\n    finally:\n        FinCase = unittest.TestCase\n'
                'else:\n    class FinElse(FinCase):\n        def testFin(self): pass\n'
                'class Checks(FallbackCase):\n    def testFallback(self): pass\n'
                'TestCase = LibraryBase\n'
                'if True:\n'
                '    class Guarded(unittest.TestCase):\n        def testCond(self): pass\n'
                'class Real(unittest.TestCase):\n    def testReal(self): pass\n'
            ),
            ['InExcept.testInExcept', 'LoopElse.testLoopElse', 'FinElse.testFin', 'Checks.testFallback', 'Guarded.testCond', 'Real.testReal'],
        )
        # Go TestMain(*testing.M) setup hook (including Unicode param name and trailing comma) is excluded, while
        # runnable TestMain(*testing.T) and Unicode test identifiers (`TestÉcart`, `TestÜbertrag`, `Testª`, `Testᵃ`) ARE counted.
        self.assertEqual(
            gate_mod._extract_go_tests(
                'package p\nimport "testing"\n'
                'func TestMain(\n\t\u03bc *testing.M,\n) {}\n'
                'func TestOne(t *testing.T) {}\n'
                'func Test\u00c9cart(t *testing.T) {}\n'
                'func Test\u00dcbertrag(t *testing.T) {}\n'
                'func Test\u00aa(t *testing.T) {}\n'
                'func Test\u1d43(t *testing.T) {}\n'
            ),
            ['TestOne', 'Test\u00c9cart', 'Test\u00dcbertrag', 'Test\u00aa', 'Test\u1d43'],
        )
        self.assertEqual(
            gate_mod._extract_go_tests(
                'package p\nimport "testing"\n'
                'func TestMain(t *testing.T) {}\n'
            ),
            ['TestMain'],
        )
        src_disc_wt = f.root / 'src_disc_wt'
        (src_disc_wt / 'src' / 'tests' / 'unit').mkdir(parents=True)
        (src_disc_wt / 'src' / 'checks').mkdir(parents=True)
        src_dotted_cmd = [sys.executable, '-m', 'unittest', 'discover', '-s', 'tests.unit', '-t', 'src', '-v']
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                b'testTotal (tests.unit.test_total.Totals) ... ok\n',
                'src/tests/unit/test_total.py', 'Totals.testTotal', 'pass',
                worktree=src_disc_wt, command=src_dotted_cmd,
            )
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                b'testTotal (checks.test_total.Totals) ... ok\n',
                'src/checks/test_total.py', 'Totals.testTotal', 'pass',
                worktree=src_disc_wt, command=[sys.executable, '-m', 'unittest', 'discover', '-s', 'checks', '-t', 'src', '-v'],
            )
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                b'testTotal (tests.unit.test_total.Totals) ... ok\n',
                'other/tests/unit/test_total.py', 'Totals.testTotal', 'pass',
                worktree=src_disc_wt, command=src_dotted_cmd,
            )
        )
        # Go package binding: alpha failure must NOT exempt beta/total_test.go::TestTotal, and duplicate
        # TestTotal across sibling files in the same package directory must be refused as ambiguous.
        go_wt = f.root / 'go_wt'
        (go_wt / 'alpha').mkdir(parents=True)
        (go_wt / 'beta').mkdir(parents=True)
        (go_wt / 'go.mod').write_text('module example.com/mod\n\ngo 1.22\n')
        (go_wt / 'beta' / 'total_test.go').write_text('package beta\nimport "testing"\nfunc TestTotal(t *testing.T) {}\n')
        alpha_fail = b'=== RUN   TestTotal\n--- FAIL: TestTotal (0.00s)\nFAIL\nFAIL\texample.com/mod/alpha\t0.002s\n'
        beta_fail = b'=== RUN   TestTotal\n--- FAIL: TestTotal (0.00s)\nFAIL\nFAIL\texample.com/mod/beta\t0.002s\n'
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(alpha_fail, 'beta/total_test.go', 'TestTotal', 'fail', worktree=go_wt)
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(beta_fail, 'beta/total_test.go', 'TestTotal', 'fail', worktree=go_wt)
        )
        (go_wt / 'beta' / 'external_test.go').write_text('//go:build extra\npackage beta_test\nimport "testing"\nfunc TestTotal(t *testing.T) {}\n')
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(beta_fail, 'beta/external_test.go', 'TestTotal', 'fail', worktree=go_wt)
        )
        # Bun/Node suite qualification (including expression-bodied arrow describe and default `node:test` import) + duplicate refusal.
        bun_src = (
            'import { describe, test } from "bun:test";\n'
            'import check from "node:test";\n'
            'describe("alpha", () => { test("computes total", () => {}); });\n'
            'describe("beta", () => { test("computes total", () => {}); });\n'
            'describe("literal", () => test("arrow body", () => {}));\n'
            'check("node default", () => {});\n'
        )
        self.assertEqual(
            gate_mod._extract_js_ts_tests(bun_src),
            ['alpha > computes total', 'beta > computes total', 'literal > arrow body', 'node default'],
        )
        bun_alpha_pass = b'math.test.ts:\n\xe2\x9c\x93 alpha > computes total [0.10ms]\n'
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(bun_alpha_pass, 'math.test.ts', 'beta > computes total', 'pass')
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(bun_alpha_pass, 'math.test.ts', 'alpha > computes total', 'pass')
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(bun_alpha_pass, 'math.test.ts', 'alpha > computes total#2', 'pass')
        )
        # Cargo module/target binding, multi-target `running 0 tests`, and exclusive `-p` for shared integration targets.
        rs_wt = f.root / 'rs_wt'
        (rs_wt / 'src').mkdir(parents=True)
        (rs_wt / 'Cargo.toml').write_text('[package]\nname = "demo"\nversion = "0.1.0"\n')
        self.assertEqual(gate_mod._extract_rust_tests(head_rs), ['feature::tests::old', 'feature::tests::bug'])
        cargo_other = b'     Running unittests src/lib.rs (target/debug/deps/demo-1234abcd)\n\nrunning 1 test\ntest other::bug ... FAILED\n'
        cargo_exact_multi = (
            b'     Running unittests src/lib.rs (target/debug/deps/demo-1234abcd)\n\nrunning 1 test\n'
            b'test feature::tests::bug ... ok\n     Running tests/other.rs (target/debug/deps/other-5678ef01)\n\nrunning 0 tests\n'
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(cargo_other, 'src/lib.rs', 'feature::tests::bug', 'fail', worktree=rs_wt)
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(cargo_exact_multi, 'src/lib.rs', 'feature::tests::bug', 'pass', worktree=rs_wt)
        )
        ws_wt = f.root / 'ws_wt'
        ws_wt.mkdir(parents=True)
        (ws_wt / 'Cargo.toml').write_text('[workspace]\nmembers = ["alpha", "beta"]\n')
        for pkg in ('alpha', 'beta'):
            (ws_wt / pkg / 'src').mkdir(parents=True)
            (ws_wt / pkg / 'tests').mkdir(parents=True)
            (ws_wt / pkg / 'Cargo.toml').write_text(
                f'[package]\nname = "{pkg}"\nversion = "0.1.0"\n[lib]\nname = "shared_lib"\n'
            )
            (ws_wt / pkg / 'src' / 'lib.rs').write_text('#[cfg(test)] mod tests { #[test] fn same() {} }\n')
            (ws_wt / pkg / 'tests' / 'common.rs').write_text('#[test] fn shared() {}\n')
        cargo_shared_fail = b'     Running tests/common.rs (target/debug/deps/common-aaaaaaaa)\n\nrunning 1 test\ntest shared ... FAILED\n'
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                cargo_shared_fail, 'beta/tests/common.rs', 'shared', 'fail',
                worktree=ws_wt, command=['cargo', 'test', '-p', 'alpha', '-p', 'beta', '--test', 'common'],
            )
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                cargo_shared_fail, 'beta/tests/common.rs', 'shared', 'fail',
                worktree=ws_wt, command=['cargo', 'test', '--manifest-path', 'beta/Cargo.toml', '--test', 'common'],
            )
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                cargo_shared_fail, 'beta/tests/common.rs', 'shared', 'fail',
                worktree=ws_wt, command=['cargo', 'test', '-p', 'beta', '--test', 'common'],
            )
        )
        cargo_same_lib = b'     Running unittests src/lib.rs (target/debug/deps/shared_lib-bbbbbbbb)\n\nrunning 1 test\ntest tests::same ... FAILED\n'
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                cargo_same_lib, 'beta/src/lib.rs', 'tests::same', 'fail',
                worktree=ws_wt, command=['cargo', 'test', '-p', 'alpha', '--lib'],
            )
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                cargo_same_lib, 'alpha/src/lib.rs', 'tests::same', 'fail',
                worktree=ws_wt, command=['cargo', 'test', '--manifest-path', 'beta/Cargo.toml', 'same'],
            )
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                cargo_same_lib, 'beta/src/lib.rs', 'tests::same', 'fail',
                worktree=ws_wt, command=['cargo', 'test', '-p', 'beta', '--lib'],
            )
        )
        # Directory-based Cargo integration target `alpha/tests/regression/main.rs` emits binary stem `regression`.
        (ws_wt / 'alpha' / 'tests' / 'regression').mkdir(parents=True)
        (ws_wt / 'alpha' / 'tests' / 'regression' / 'main.rs').write_text('#[test] fn verifies() {}\n')
        cargo_dir_int = b'     Running tests/regression/main.rs (target/debug/deps/regression-cccccccc)\n\nrunning 1 test\ntest verifies ... ok\n'
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                cargo_dir_int, 'alpha/tests/regression/main.rs', 'verifies', 'pass',
                worktree=ws_wt, command=['cargo', 'test', '-p', 'alpha', '--test', 'regression', 'verifies'],
            )
        )
        # Independent nested Cargo package with the same name as root `alpha` (using single-quoted TOML strings)
        # MUST require `--manifest-path sub/Cargo.toml`, manifest-declared standalone `[[test]]` files outside `tests/`
        # are recognized for overlay, and dual-use `[lib]`+`[[test]]` files are blocked from whole-file overlay while
        # still accepting both `--lib` and `--test dual` runner headers.
        nested_wt = f.root / 'nested_wt'
        (nested_wt / 'src').mkdir(parents=True)
        (nested_wt / 'src' / 'lib.rs').write_text('pub fn root_val() {}\n')
        (nested_wt / 'sub' / 'integration').mkdir(parents=True)
        (nested_wt / 'Cargo.toml').write_text('[package]\nname = "alpha"\nversion = "0.1.0"\n')
        (nested_wt / 'sub' / 'Cargo.toml').write_text(
            "[package]\nname = 'alpha'\nversion = '0.1.0'\n"
            "[lib]\nname = 'alpha'\npath = 'shared.rs'\n"
            "[[test]]\nname = 'regression'\npath = 'integration/regression.rs'\n"
            "[[test]]\nname = 'dual'\npath = 'shared.rs'\n"
        )
        (nested_wt / 'sub' / 'shared.rs').write_text('pub fn val() -> bool { true }\n#[cfg(test)] mod tests { #[test] fn same() {} }\n')
        (nested_wt / 'sub' / 'integration' / 'regression.rs').write_text('#[test] fn reg() {}\n')
        self.assertTrue(gate_mod._is_cargo_manifest_test_file(nested_wt, 'sub/integration/regression.rs'))
        self.assertFalse(gate_mod._is_cargo_manifest_test_file(nested_wt, 'sub/shared.rs'))
        self.assertTrue(gate_mod._is_cargo_non_test_target_file(nested_wt, 'sub/shared.rs'))
        # Cross-package dual-use: beta declaring `[lib] path = "../alpha/tests/shared.rs"` blocks whole-file overlay
        # AND accepts `cargo test -p beta --lib` with relative header `Running unittests ../alpha/tests/shared.rs`.
        xpkg_wt = f.root / 'xpkg_wt'
        (xpkg_wt / 'alpha' / 'src').mkdir(parents=True)
        (xpkg_wt / 'alpha' / 'tests').mkdir(parents=True)
        (xpkg_wt / 'beta').mkdir(parents=True)
        (xpkg_wt / 'Cargo.toml').write_text('[workspace]\nmembers = ["alpha", "beta"]\n')
        (xpkg_wt / 'alpha' / 'Cargo.toml').write_text('[package]\nname = "alpha"\nversion = "0.1.0"\n')
        (xpkg_wt / 'alpha' / 'src' / 'lib.rs').write_text(
            'const _: char = \'"\';\n'
            '# /* c */ [path /* c */ = /* c */ "..\\x2ftests\\u{2f}included.rs"] mod inc;\n'
            'include /* c */ ! (/* c */ "../tests//inc_macro.rs");\n'
            'mod inner { include!{"empty.inc"} const _: &str = "}"; #[path = "../../tests/in_mod.rs"] mod m; }\n'
            '#[path = "../tests"] mod via_path { #[path = "via_mod.rs"] mod v; }\n'
        )
        (xpkg_wt / 'alpha' / 'tests' / 'included.rs').write_text('pub fn v() -> i32 { 0 }\n#[cfg(test)] mod t { #[test] fn ok() {} }\n')
        (xpkg_wt / 'alpha' / 'tests' / 'inc_macro.rs').write_text('pub fn im() -> i32 { 0 }\n#[cfg(test)] mod t { #[test] fn ok() {} }\n')
        (xpkg_wt / 'alpha' / 'tests' / 'in_mod.rs').write_text('pub fn m() -> i32 { 0 }\n#[cfg(test)] mod t { #[test] fn ok() {} }\n')
        (xpkg_wt / 'alpha' / 'tests' / 'via_mod.rs').write_text('pub fn vm() -> i32 { 0 }\n#[cfg(test)] mod t { #[test] fn ok() {} }\n')
        (xpkg_wt / 'alpha' / 'tests' / 'shared.rs').write_text('pub fn value() -> i32 { 0 }\n#[cfg(test)] mod tests { #[test] fn verifies() {} }\n')
        (xpkg_wt / 'beta' / 'Cargo.toml').write_text(
            '[package]\nname = "beta"\nversion = "0.1.0"\n[lib]\nname = "beta"\npath = "../alpha/tests/shared.rs"\n'
        )
        self.assertTrue(gate_mod._is_cargo_non_test_target_file(xpkg_wt, 'alpha/tests/shared.rs'))
        self.assertTrue(gate_mod._is_cargo_non_test_target_file(xpkg_wt, 'alpha/tests/included.rs'))
        self.assertTrue(gate_mod._is_cargo_non_test_target_file(xpkg_wt, 'alpha/tests/inc_macro.rs'))
        self.assertTrue(gate_mod._is_cargo_non_test_target_file(xpkg_wt, 'alpha/tests/in_mod.rs'))
        self.assertTrue(gate_mod._is_cargo_non_test_target_file(xpkg_wt, 'alpha/tests/via_mod.rs'))
        # Invalid nested Cargo.toml causes classification to fail closed (refuse whole-file overlay).
        bad_toml_wt = f.root / 'bad_toml_wt'
        (bad_toml_wt / 'tests').mkdir(parents=True)
        (bad_toml_wt / 'nested').mkdir(parents=True)
        (bad_toml_wt / 'Cargo.toml').write_text('[package]\nname = "okpkg"\nversion = "0.1.0"\n')
        (bad_toml_wt / 'tests' / 'example.rs').write_text('#[test] fn ex() {}\n')
        (bad_toml_wt / 'nested' / 'Cargo.toml').write_text('[package]\nname = "nested"\nversion = ???\n')
        self.assertEqual(gate_mod._cargo_file_target_kinds(bad_toml_wt, 'tests/example.rs'), (False, True))
        cargo_xpkg_ok = b'     Running unittests ../alpha/tests/shared.rs (target/debug/deps/beta-12345678)\n\nrunning 1 test\ntest tests::verifies ... ok\n'
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                cargo_xpkg_ok, 'alpha/tests/shared.rs', 'tests::verifies', 'pass',
                worktree=xpkg_wt, command=['cargo', 'test', '-p', 'beta', '--lib', 'tests::verifies', '--', '--exact'],
            )
        )
        # Implicit path-dependency workspace member (`[workspace]` + `alpha = { path = "alpha" }`) is accepted.
        imp_ws = f.root / 'imp_ws'
        (imp_ws / 'src').mkdir(parents=True)
        (imp_ws / 'alpha' / 'src').mkdir(parents=True)
        (imp_ws / 'Cargo.toml').write_text(
            '[package]\nname = "rootpkg"\nversion = "0.1.0"\n'
            '[dependencies]\nalpha = { path = "alpha" }\n'
            '[workspace]\n'
        )
        (imp_ws / 'src' / 'lib.rs').write_text('pub fn r() {}\n')
        (imp_ws / 'alpha' / 'Cargo.toml').write_text('[package]\nname = "alpha"\nversion = "0.1.0"\n')
        (imp_ws / 'alpha' / 'src' / 'lib.rs').write_text('#[cfg(test)] mod tests { #[test] fn reg() {} }\n')
        cargo_imp_ok = b'     Running unittests src/lib.rs (target/debug/deps/alpha-eeeeeeee)\n\nrunning 1 test\ntest tests::reg ... ok\n'
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                cargo_imp_ok, 'alpha/src/lib.rs', 'tests::reg', 'pass',
                worktree=imp_ws, command=['cargo', 'test', '--offline', '-p', 'alpha', 'tests::reg'],
            )
        )
        cargo_shared_lib = b'     Running unittests shared.rs (target/debug/deps/alpha-dddddddd)\n\nrunning 1 test\ntest tests::same ... FAILED\n'
        cargo_shared_dual = b'     Running shared.rs (target/debug/deps/dual-ffffffff)\n\nrunning 1 test\ntest tests::same ... ok\n'
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                cargo_shared_lib, 'sub/shared.rs', 'tests::same', 'fail',
                worktree=nested_wt, command=['cargo', 'test', '-p', 'alpha', '--manifest-path', 'Cargo.toml'],
            )
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                cargo_shared_lib, 'sub/shared.rs', 'tests::same', 'fail',
                worktree=nested_wt, command=['cargo', 'test', '--manifest-path', 'sub/Cargo.toml'],
            )
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                cargo_shared_dual, 'sub/shared.rs', 'tests::same', 'pass',
                worktree=nested_wt, command=['cargo', 'test', '--manifest-path', 'sub/Cargo.toml', '--test', 'dual'],
            )
        )
        # Swift XCTest module binding (including hyphenated SwiftPM target names), Swift Testing unanchored/--skip,
        # prefix-without-delimiter, and regex alternation refusal, plus parallel Swift Testing suites.
        sw_wt = f.root / 'sw_wt'
        (sw_wt / 'Tests' / 'AlphaTests').mkdir(parents=True)
        (sw_wt / 'Tests' / 'BetaTests').mkdir(parents=True)
        (sw_wt / 'Tests' / 'Review-Tests').mkdir(parents=True)
        (sw_wt / 'Package.swift').write_text(
            'let package = Package(name: "P", targets: ['
            '.testTarget(name: "AlphaTests"), .testTarget(name: "BetaTests"), .testTarget(name: "Review-Tests")])\n'
        )
        (sw_wt / 'Tests' / 'AlphaTests' / 'DupTests.swift').write_text('struct DupTests { @Test func same() {} }\n')
        (sw_wt / 'Tests' / 'BetaTests' / 'DupTests.swift').write_text('struct DupTests { @Test func same() {} }\n')
        xc_alpha = b"Test Case '-[AlphaTests.TotalTests testTotal]' passed (0.001 seconds).\n"
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(xc_alpha, 'Tests/BetaTests/TotalTests.swift', 'TotalTests.testTotal', 'pass', worktree=sw_wt)
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(xc_alpha, 'Tests/AlphaTests/TotalTests.swift', 'TotalTests.testTotal', 'pass', worktree=sw_wt)
        )
        xc_hyphen = b"Test Case '-[Review_Tests.TotalTests testTotal]' passed (0.001 seconds).\n"
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(xc_hyphen, 'Tests/Review-Tests/TotalTests.swift', 'TotalTests.testTotal', 'pass', worktree=sw_wt)
        )
        st_dup_fail = '\u25c7 Suite DupTests started.\n\u2718 Test same() failed after 0.001 seconds.\n'.encode('utf-8')
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                st_dup_fail, 'Tests/AlphaTests/DupTests.swift', 'DupTests.same', 'fail',
                worktree=sw_wt, command=['swift', 'test', '--filter', r'^AlphaTests\.Never|BetaTests'],
            )
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                st_dup_fail, 'Tests/AlphaTests/DupTests.swift', 'DupTests.same', 'fail',
                worktree=sw_wt, command=['swift', 'test', '--filter', r'AlphaTests\.DupTests/same', '--skip', r'^AlphaTests\.'],
            )
        )
        self.assertIsNotNone(
            gate_mod._verify_runner_test_outcome(
                st_dup_fail, 'Tests/AlphaTests/DupTests.swift', 'DupTests.same', 'fail',
                worktree=sw_wt, command=['swift', 'test', '--filter', r'^AlphaTests'],
            )
        )
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(
                st_dup_fail, 'Tests/AlphaTests/DupTests.swift', 'DupTests.same', 'fail',
                worktree=sw_wt, command=['swift', 'test', '--filter', r'^AlphaTests\.DupTests/same$'],
            )
        )
        st_parallel = (
            '\u25c7 Suite SlowTests started.\n'
            '\u25c7 Suite FastTests started.\n'
            '\u2714 Suite FastTests passed after 0.001 seconds.\n'
            '\u2714 Test slowTotal() passed after 0.002 seconds.\n'
        ).encode('utf-8')
        self.assertIsNone(
            gate_mod._verify_runner_test_outcome(st_parallel, 'Tests/AlphaTests/SlowTests.swift', 'SlowTests.slowTotal', 'pass', worktree=sw_wt)
        )

        # 6. Mechanically verify both real bug-fix tests (`T.test_bugfix_rejects_none` and `Other.test_feature_commutes`)
        #    with verbose runner output!
        for test_id, unittest_arg in (
            ('test_app.py::T.test_bugfix_rejects_none', 'test_app.T.test_bugfix_rejects_none'),
            ('test_app.py::Other.test_feature_commutes', 'test_app.Other.test_feature_commutes'),
        ):
            good_bf = f.gate(
                'record', 'bugfix-test', '--test', test_id, '--',
                sys.executable, '-m', 'unittest', '-v', unittest_arg,
                env=env,
            )
            self.assertEqual(good_bf.returncode, 0, good_bf.stdout + good_bf.stderr)
            rec = self.last_receipt(f)
            self.assertEqual(rec['kind'], 'bugfix_test')
            self.assertEqual(rec['tests'], [test_id])
            self.assertNotEqual(rec['base_exit'], 0)
            self.assertEqual(rec['head_exit'], 0)

        # Now `gate check` PASSES: 1 counted feature test (`T.test_feature_commutes`) <= 1, plus 2 verified bug-fix tests!
        chk_after = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env)
        checks_after = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_after.stdout)['checks']}
        self.assertEqual(chk_after.returncode, 0, checks_after)
        self.assertEqual(
            checks_after['test_budget'],
            ('PASS', 'tier S (2 rule(s), cap 1 journey + 1 test(s)): added 0 journey(s) + 1 test(s), 2 bug-fix test(s) verified'),
        )

        # 7. Keep HEAD 100% FIXED, retarget PR base from main -> stack: prior bugfix-test receipts on HEAD
        #    must be rejected with the exact stale-base diagnostic!
        old_base = f.base()
        fixed_head = f.head()
        f.set_github(pr={'baseRefName': 'stack', 'baseRefOid': stack_sha})
        self.assertEqual(f.head(), fixed_head)
        scan_path = os.environ.get('TSTACK_TEST_INTEGRITY_SCAN', str(Path.home() / '.claude/skills/test-integrity/scan.py'))
        stack_scan = subprocess.run([sys.executable, scan_path, '--base', stack_sha, '--json'], cwd=f.work, capture_output=True, text=True)
        stack_rulings = f.root / 'stack_rulings.txt'
        stack_rulings.write_text(
            ''.join(f'{fl["id"]} KEEP R7 test change matches the request\n' for fl in json.loads(stack_scan.stdout)['flags'])
            + 'VERDICT: PASS\n'
        )
        for step in (
            ('record', 'integrity', '--base', 'stack', '--judge-model', 'gpt-6.2-sol',
             '--author-model', 'claude-opus-5-5', '--rulings', str(stack_rulings)),
            ('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', 'claude-opus-5-5',
             '--verdict', 'APPROVE', '--rounds', '1',
             '--reviewed-base', stack_sha, '--reviewed-head', fixed_head),
        ):
            proc = f.gate(*step)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        chk_stale = f.gate('check', '--repo', 'owner/app', '--pr', '7', '--json', env=env)
        checks_stale = {c['name']: (c['status'], c['detail']) for c in json.loads(chk_stale.stdout)['checks']}
        self.assertEqual(chk_stale.returncode, 1, checks_stale)
        self.assertEqual(checks_stale['test_budget'][0], 'FAIL', checks_stale)
        self.assertIn(
            f'stale bugfix-test receipt(s) recorded on base {old_base[:12]}, but PR base is {stack_sha[:12]}',
            checks_stale['test_budget'][1],
        )


if __name__ == '__main__':
    unittest.main()
