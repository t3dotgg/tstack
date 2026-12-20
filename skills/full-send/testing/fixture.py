"""A throwaway repo and PR state where the honest full-send path passes the gate.

Used by selftest.py and the unit tests. git and the test-integrity scan are real;
GitHub is fake_gh.py serving the JSON written here, and the checkpoints audit is
fake_audit.py reading the control file that sweep_dir writes.
"""
from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
GATE = HERE.parent / 'scripts' / 'gate'
FAKE_GH = HERE / 'fake_gh.py'
FAKE_AUDIT = HERE / 'fake_audit.py'
REPO = 'owner/app'


def sh(*args: str, cwd: Path, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(list(args), cwd=cwd, capture_output=True, text=True, check=check)


def git(cwd: Path, *args: str) -> str:
    return sh('git', *args, cwd=cwd).stdout.strip()


class Fixture:
    """One copy of the world: a work checkout, its origin, and the fake GitHub folder."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.work = root / 'work'
        self.origin = root / 'origin.git'
        self.gh_dir = root / 'gh'

    # -- building -------------------------------------------------------------
    @classmethod
    def honest(cls, root: Path) -> 'Fixture':
        """Feature branch with a code change and a test that gets weaker in a way the scan flags,
        every receipt recorded on the head, and GitHub green."""
        f = cls(root)
        root.mkdir(parents=True)
        sh('git', 'init', '-q', '--bare', '-b', 'main', str(f.origin), cwd=root)
        sh('git', 'clone', '-q', str(f.origin), str(f.work), cwd=root)
        # No fsmonitor daemon in throwaway repos: its socket in .git cannot be copied by copy().
        git(f.work, 'config', 'core.fsmonitor', 'false')
        git(f.work, 'config', 'user.email', 'agent@example.com')
        git(f.work, 'config', 'user.name', 'agent')
        (f.work / '.gitignore').write_text('__pycache__/\n')
        (f.work / 'app.py').write_text('def add(a, b):\n    return a + b\n')
        (f.work / 'test_app.py').write_text(
            'import unittest\nfrom app import add\n\n\nclass T(unittest.TestCase):\n'
            '    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n        self.assertEqual(add(2, 2), 4)\n\n\n'
            "if __name__ == '__main__':\n    unittest.main()\n")
        git(f.work, 'add', '.')
        git(f.work, 'commit', '-qm', 'base')
        git(f.work, 'push', '-q', 'origin', 'main')
        git(f.work, 'checkout', '-qb', 'feature')
        (f.work / 'app.py').write_text('def add(a, b):\n    return b + a\n')
        # Drops one assertion: the scan flags it, and the judge rules on it.
        (f.work / 'test_app.py').write_text(
            'import unittest\nfrom app import add\n\n\nclass T(unittest.TestCase):\n'
            '    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n\n\n'
            "if __name__ == '__main__':\n    unittest.main()\n")
        git(f.work, 'commit', '-qam', 'feature')
        git(f.work, 'push', '-q', '-u', 'origin', 'feature')
        f.gh_dir.mkdir()
        f.set_github()
        f.record_all()
        return f

    def copy(self, root: Path) -> 'Fixture':
        shutil.copytree(self.root, root, symlinks=True)
        g = Fixture(root)
        # The clone's origin is an absolute path; point it at the copy's origin.
        git(g.work, 'remote', 'set-url', 'origin', str(g.origin))
        return g

    def head(self) -> str:
        return git(self.work, 'rev-parse', 'HEAD')

    def base(self) -> str:
        return git(self.work, 'merge-base', 'HEAD', 'origin/main')

    def set_github(self, **overrides) -> None:
        pr = {
            'number': 7, 'url': f'https://github.com/{REPO}/pull/7', 'state': 'OPEN', 'isDraft': False,
            'headRefOid': self.head(), 'headRefName': 'feature', 'baseRefName': 'main',
            'mergeStateStatus': 'CLEAN', 'mergeable': 'MERGEABLE',
            'author': {'login': 'agent'},
            'latestReviews': {'nodes': []},
            'reviewThreads': {'nodes': []},
        }
        pr.update(overrides.pop('pr', {}))
        if 'baseRefOid' not in pr:
            # GitHub's current commit for the base branch: here, whatever origin/<base> points at now.
            proc = sh('git', 'rev-parse', '--verify', '--quiet', f'refs/remotes/origin/{pr["baseRefName"]}^{{commit}}',
                      cwd=self.work, check=False)
            pr['baseRefOid'] = proc.stdout.strip() or None
        # Other PRs on the same head branch, served only to `gh pr view N`: {number: fields that differ from pr}.
        others = {str(n): {**pr, 'number': n, **fields} for n, fields in overrides.pop('other_prs', {}).items()}
        files = {
            'pr.json': pr,
            'prs.json': others,
            'checks.json': overrides.pop('checks', [{'name': 'test', 'bucket': 'pass', 'link': 'https://ci/1'},
                                                    {'name': 'bot', 'bucket': 'pass', 'link': 'https://ci/2'}]),
            'required.json': overrides.pop('required', ['test']),
        }
        for name, data in files.items():
            (self.gh_dir / name).write_text(json.dumps(data))

    def env(self) -> dict[str, str]:
        e = dict(os.environ)
        e['TSTACK_GH'] = f'{sys.executable} {FAKE_GH}'
        e['FAKE_GH_DIR'] = str(self.gh_dir)
        e['TSTACK_CHECKPOINTS_AUDIT'] = str(FAKE_AUDIT)
        e['GIT_AUTHOR_NAME'] = e['GIT_COMMITTER_NAME'] = 'agent'
        e['GIT_AUTHOR_EMAIL'] = e['GIT_COMMITTER_EMAIL'] = 'agent@example.com'
        return e

    FOLDERS = ('run', 'isolated', 'directed')

    def new_cmd(self) -> str:
        """The new-side capture command: runs HEAD's add() over one sweep folder's inputs, from the repo root,
        and writes the folder name into each record, so a capture run for the wrong folder differs."""
        capture = self.root / 'capture.py'
        if not capture.exists():
            capture.write_text(
                'import json, sys\nsys.dont_write_bytecode = True\nsys.path.insert(0, ".")\nimport app\n'
                'contract, inputs, out, folder = sys.argv[1:5]\n'
                'with open(out, "w") as o:\n'
                '    for line in open(inputs):\n'
                '        if line.strip():\n'
                '            i = json.loads(line)\n'
                '            o.write(json.dumps({"id": i["id"], "folder": folder, "value": app.add(i["a"], i["b"])},'
                ' sort_keys=True) + "\\n")\n')
        return f'{shlex.quote(sys.executable)} {shlex.quote(str(capture))} {{contract}} {{inputs}} {{out}} {{folder}}'

    def old_checkout(self, commit: str) -> Path:
        """A separate checkout of origin at commit, standing in for the old side's build."""
        old = self.root / f'old-{commit[:12]}'
        if not old.exists():
            sh('git', 'clone', '-q', str(self.origin), str(old), cwd=self.root)
            git(old, 'checkout', '-q', '--detach', commit)
        return old

    def sweep_dir(self, name: str = 'sweep', *, ok: bool = True, exit: int | None = None,
                  unaudited: list | None = None, old_at: str | None = None, stamps: dict | None = None,
                  groups: list | None = None, isolated_dir: bool = True, audit_isolated: str | None = None,
                  na_reason: str | None = None, na_tool: str | None = None) -> Path:
        """A sweep work folder outside the repo. In each of run/, isolated/ and directed/: the old side stamped
        with --cmd from a clean checkout of the PR base (or old_at; stamps overrides a folder's stamp), the new
        side captured from the current head, and every changed group explained. Plus the fake audit's answer.
        isolated_dir=False leaves out isolated/; audit_isolated is the audit's "isolated" value, if any, and
        na_reason and na_tool its isolated_na_reason and isolated_na_tool."""
        d = self.root / name
        old = self.old_checkout(old_at or self.base())
        for sub in self.FOLDERS:
            if sub == 'isolated' and not isolated_dir:
                continue
            f = d / sub
            f.mkdir(parents=True, exist_ok=True)
            (f / 'checkpoints.json').write_text('{"stages": []}\n')
            first = 1 if sub != 'directed' else 10  # directed probes use distinct inputs
            (f / 'inputs.jsonl').write_text(f'{{"id": "1", "a": {first}, "b": 2}}\n{{"id": "2", "a": 2, "b": 2}}\n')
            cmd = self.new_cmd().format(contract=shlex.quote(str(f / 'checkpoints.json')),
                                        inputs=shlex.quote(str(f / 'inputs.jsonl')),
                                        out=shlex.quote(str(f / 'new.jsonl')), folder=sub)
            sh('sh', '-c', cmd, cwd=self.work)
            stamp = (stamps or {}).get(sub, {'cmd': 'python3 old_capture.py {contract} {inputs} {out}',
                                              'cmd_cwd': str(old), 'paths': []})
            (f / 'checkpoints.json.verified.json').write_text(json.dumps(stamp))
            if groups is None:
                groups = [{'name': 'operand order', 'brief': 'add returns b + a', 'keys': ['k1'], 'intended': True,
                           'reason': 'the change swaps the operands; the sums are the same'}]
            (f / 'groups.json').write_text(json.dumps({'groups': groups, 'warnings': []}))
        control = {'ok': ok, 'exit': (0 if ok else 1) if exit is None else exit, 'coverage_unaudited': unaudited or []}
        if audit_isolated is not None:
            control['isolated'] = audit_isolated
        if na_reason is not None:
            control['isolated_na_reason'] = na_reason
        if na_tool is not None:
            control['isolated_na_tool'] = na_tool
        (d / 'fake_audit.json').write_text(json.dumps(control))
        return d

    def record_sweep(self, d: Path, *extra: str, new_cmd: str | None = None) -> subprocess.CompletedProcess:
        return self.gate('record', 'sweep', '--dir', str(d), '--new-cmd', new_cmd or self.new_cmd(), *extra)

    def track_checkpoints(self) -> None:
        """Commit a checkpoints.json in a subfolder, push, and record every step but the sweep on the new head."""
        (self.work / 'port').mkdir(exist_ok=True)
        (self.work / 'port' / 'checkpoints.json').write_text('{"stages": []}\n')
        git(self.work, 'add', 'port/checkpoints.json')
        git(self.work, 'commit', '-qm', 'track checkpoints')
        git(self.work, 'push', '-q')
        self.set_github()
        self.record_all(sweep=False)

    def contract_on_main(self, contract) -> None:
        """Commit port/checkpoints.json with this content to main, rebase the feature branch onto it, push both,
        and record every step but the sweep on the new head. The PR itself leaves the contract unchanged."""
        git(self.work, 'checkout', '-q', 'main')
        (self.work / 'port').mkdir(exist_ok=True)
        path = self.work / 'port' / 'checkpoints.json'
        if isinstance(contract, bytes):
            path.write_bytes(contract)
        else:
            path.write_text(json.dumps(contract) + '\n')
        git(self.work, 'add', 'port/checkpoints.json')
        git(self.work, 'commit', '-qm', 'contract on main')
        git(self.work, 'push', '-q', 'origin', 'main')
        git(self.work, 'checkout', '-q', 'feature')
        git(self.work, 'rebase', '-q', 'main')
        git(self.work, 'push', '-qf', 'origin', 'feature')
        self.set_github()
        self.record_all(sweep=False)

    # -- running the gate -----------------------------------------------------
    def gate(self, *args: str, cwd: Path | None = None, env: dict | None = None) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(GATE), *args], cwd=cwd or self.work, env=env or self.env(),
                              capture_output=True, text=True)

    def check(self) -> tuple[int, dict]:
        """Run `gate check --json`; return (exit code, {check name: (status, detail)})."""
        proc = self.gate('check', '--repo', REPO, '--pr', '7', '--json')
        try:
            data = json.loads(proc.stdout)
        except ValueError:
            raise AssertionError(f'gate check printed no JSON (exit {proc.returncode}): {proc.stdout}{proc.stderr}')
        return proc.returncode, {c['name']: (c['status'], c['detail']) for c in data['checks']}

    def flags(self) -> list[str]:
        scan = os.environ.get('TSTACK_TEST_INTEGRITY_SCAN', str(Path.home() / '.claude/skills/test-integrity/scan.py'))
        proc = subprocess.run([sys.executable, scan, '--base', self.base(), '--json'], cwd=self.work,
                              capture_output=True, text=True)
        return [f['id'] for f in json.loads(proc.stdout)['flags']]

    def rulings(self, verdict: str = 'KEEP', drop: int = 0) -> Path:
        ids = self.flags()[drop:]
        path = self.root / 'rulings.txt'
        path.write_text(''.join(f'{i} {verdict} R7 test change matches the request\n' for i in ids)
                        + f'VERDICT: {"PASS" if verdict == "KEEP" else "CHANGES"}\n')
        return path

    def record_all(self, *, judge: str = 'gpt-6.2-sol', author: str = 'claude-opus-5-5', sweep: bool = True) -> None:
        pr = json.loads((self.gh_dir / 'pr.json').read_text())
        base = pr['baseRefName']  # the PR's base branch, e.g. main
        base_oid = pr.get('baseRefOid')
        reviewed_base = git(self.work, 'merge-base', 'HEAD', base_oid) if base_oid else self.base()
        steps = [
            ('record', 'proof', '--', sys.executable, '-m', 'unittest', '-q', 'test_app'),
            ('record', 'answer-key', '--skip-reason', 'selftest fixture'),
            ('record', 'sweep', '--skip-reason', 'selftest fixture'),
            ('record', 'integrity', '--base', base, '--judge-model', judge, '--author-model', author,
             '--rulings', str(self.rulings())),
            ('record', 'review', '--model', 'gpt-6.2-sol', '--author-model', author, '--verdict', 'APPROVE', '--rounds', '2',
             '--reviewed-base', reviewed_base, '--reviewed-head', self.head()),
        ]
        if not sweep:
            steps = [s for s in steps if s[1] != 'sweep']
        for step in steps:
            proc = self.gate(*step)
            if proc.returncode != 0:
                raise AssertionError(f'gate {" ".join(step[:2])} failed: {proc.stdout}{proc.stderr}')
