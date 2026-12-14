from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import unittest
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
INSTALLER_PATH = REPO_ROOT / "skills" / "full-send" / "scripts" / "fullsend-install-hooks"
HOOK_PATH = REPO_ROOT / "skills" / "full-send" / "scripts" / "fullsend-hook"
FIXTURES_DIR = REPO_ROOT / "tests" / "fixtures" / "fullsend_hook"
SCRATCH_ROOT = REPO_ROOT / ".scratch"


def make_isolated_sandbox(testcase: unittest.TestCase) -> Tuple[Path, Path, Path, Path]:
    """Create a sandbox strictly under <repo>/.scratch/ with isolated target_home, env_home, and tmpdir."""
    SCRATCH_ROOT.mkdir(parents=True, exist_ok=True)
    sandbox = SCRATCH_ROOT / f"install-hooks-test-{os.getpid()}-{uuid.uuid4().hex[:10]}"
    target_home = sandbox / "target_home"
    env_home = sandbox / "env_home"
    tmp_dir = sandbox / "tmp"
    target_home.mkdir(parents=True, exist_ok=True)
    env_home.mkdir(parents=True, exist_ok=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    def _cleanup() -> None:
        shutil.rmtree(sandbox, ignore_errors=True)
        try:
            SCRATCH_ROOT.rmdir()
        except OSError:
            pass

    testcase.addCleanup(_cleanup)
    return sandbox, target_home, env_home, tmp_dir


def run_installer(
    args: Sequence[str],
    *,
    env_home: Path,
    tmp_dir: Path,
    installer_bin: Path = INSTALLER_PATH,
    minimal_path: bool = True,
    extra_env: Optional[Dict[str, str]] = None,
) -> subprocess.CompletedProcess[str]:
    env: Dict[str, str] = {
        "HOME": str(env_home),
        "TMPDIR": str(tmp_dir),
        "PATH": "/usr/bin:/bin" if minimal_path else os.environ.get("PATH", "/usr/bin:/bin"),
    }
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [str(installer_bin), *args],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
    )


def independent_codex_trust_hash(
    event_name: str,
    matcher: Optional[str],
    command: str,
    *,
    timeout: int = 600,
    is_async: bool = False,
) -> str:
    """Independently compute Codex's sha256:... hook fingerprint from the pinned fixture spec."""
    spec = json.loads((FIXTURES_DIR / "codex_trust.json").read_text(encoding="utf-8"))
    ev_snake = spec["event_snake_names"][event_name]
    handler_obj: Dict[str, Any] = {
        "async": is_async,
        "command": command,
        "timeout": timeout,
        "type": "command",
    }
    identity: Dict[str, Any] = {
        "event_name": ev_snake,
        "hooks": [handler_obj],
    }
    if event_name in spec["tool_events_with_matcher"] and matcher is not None:
        identity["matcher"] = matcher
    canonical = json.dumps(identity, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return spec["hash_prefix"] + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def extract_toml_hooks_state_blocks(toml_text: str) -> Dict[str, str]:
    """Independently extract `[hooks.state."<key>"]` -> `trusted_hash` pairs from config.toml."""
    pattern = re.compile(
        r'^\[hooks\.state\.("(?:[^"\\]|\\.)*")\]\s*\n((?:(?!^\[).*\n?)*)',
        re.MULTILINE,
    )
    found: Dict[str, str] = {}
    for match in pattern.finditer(toml_text):
        key = json.loads(match.group(1))
        body = match.group(2)
        hash_match = re.search(r'^\s*trusted_hash\s*=\s*("(?:[^"\\]|\\.)*")\s*$', body, re.MULTILINE)
        if hash_match is not None:
            if key in found:
                raise AssertionError(f"Duplicate hooks.state table for {key}")
            found[key] = json.loads(hash_match.group(1))
    return found


def snapshot_directory(root: Path) -> Optional[Dict[str, Tuple[str, Any]]]:
    if not root.exists() and not root.is_symlink():
        return None
    snap: Dict[str, Tuple[str, Any]] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        rel_dir = os.path.relpath(dirpath, root)
        if rel_dir != ".":
            snap[rel_dir] = ("dir", None)
        for dname in dirnames:
            dp = Path(dirpath) / dname
            if dp.is_symlink():
                snap[os.path.relpath(dp, root)] = ("symlink", os.readlink(dp))
        for fname in filenames:
            fp = Path(dirpath) / fname
            rel_f = os.path.relpath(fp, root)
            if fp.is_symlink():
                snap[rel_f] = ("symlink", os.readlink(fp))
            else:
                snap[rel_f] = ("file", fp.read_bytes())
    return snap


class FullsendInstallHooksTest(unittest.TestCase):
    def test_fresh_install_shared_claude_grok_and_absent_harness_skip(self) -> None:
        _, target_home, env_home, tmp_dir = make_isolated_sandbox(self)
        resolved_hook = str(HOOK_PATH.resolve())

        # Case A: completely empty target_home (no .claude, .grok, .codex, or Antigravity dirs)
        proc = run_installer(["--home", str(target_home)], env_home=env_home, tmp_dir=tmp_dir, minimal_path=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotEqual(proc.stdout.strip(), "")
        self.assertEqual(list(env_home.iterdir()), [])
        self.assertFalse((target_home / ".grok").exists())
        self.assertFalse((target_home / ".codex").exists())
        self.assertFalse((target_home / ".gemini").exists())
        self.assertFalse((target_home / ".t3" / "userdata" / "providers" / "antigravity").exists())

        settings_path = target_home / ".claude" / "settings.json"
        self.assertTrue(settings_path.is_file())
        claude_doc = json.loads(settings_path.read_text(encoding="utf-8"))
        expected_claude_cmd = f"{resolved_hook} --harness claude"
        self.assertIn(str(settings_path), proc.stdout)
        self.assertIn(expected_claude_cmd, proc.stdout)
        self.assertEqual(
            claude_doc,
            {
                "hooks": {
                    "UserPromptSubmit": [
                        {
                            "hooks": [
                                {
                                    "type": "command",
                                    "command": expected_claude_cmd,
                                }
                            ]
                        }
                    ],
                    "PreToolUse": [
                        {
                            "matcher": "Bash|run_terminal_command",
                            "hooks": [
                                {
                                    "type": "command",
                                    "command": expected_claude_cmd,
                                    "onFailure": "block",
                                }
                            ],
                        }
                    ],
                }
            },
        )

        # Case B: pre-existing Grok home and config.toml remain byte-identical; no copied/symlinked hook
        grok_dir = target_home / ".grok"
        grok_dir.mkdir(parents=True)
        grok_toml = 'model = "grok-4"\n[compat.claude]\nhooks = true\n'
        (grok_dir / "config.toml").write_text(grok_toml, encoding="utf-8")
        grok_before = snapshot_directory(grok_dir)

        proc2 = run_installer(["--home", str(target_home)], env_home=env_home, tmp_dir=tmp_dir, minimal_path=True)
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        self.assertEqual(snapshot_directory(grok_dir), grok_before)
        all_names = [p.name for p in target_home.rglob("*")]
        self.assertNotIn("fullsend-hook", all_names)
        self.assertEqual([n for n in all_names if n.endswith(".tmp") or n.startswith(".fullsend-")], [])

    def test_idempotency_moved_checkout_and_unrelated_preservation(self) -> None:
        sandbox, target_home, env_home, tmp_dir = make_isolated_sandbox(self)

        checkout_a = sandbox / "checkout_a"
        checkout_b = sandbox / "checkout_b"
        for co in (checkout_a, checkout_b):
            co.mkdir(parents=True)
            shutil.copy2(INSTALLER_PATH, co / "fullsend-install-hooks")
            shutil.copy2(HOOK_PATH, co / "fullsend-hook")
            os.chmod(co / "fullsend-install-hooks", 0o755)
            os.chmod(co / "fullsend-hook", 0o755)

        # Populate unrelated settings and hooks across Claude, custom CODEX_HOME, default .codex, and Antigravity
        (target_home / ".claude").mkdir(parents=True)
        initial_claude = {
            "alwaysThinkingEnabled": True,
            "permissions": {"allow": ["Read"]},
            "hooks": {
                "PostToolUse": [{"matcher": "Write", "hooks": [{"type": "command", "command": "echo post"}]}],
                "PreToolUse": [{"matcher": "Write", "hooks": [{"type": "command", "command": "echo pre-write"}]}],
            },
        }
        (target_home / ".claude" / "settings.json").write_text(json.dumps(initial_claude, indent=2) + "\n", encoding="utf-8")

        default_codex = target_home / ".codex"
        default_codex.mkdir(parents=True)
        (default_codex / "marker.txt").write_text("leave-default-untouched\n", encoding="utf-8")
        default_codex_before = snapshot_directory(default_codex)

        custom_codex = target_home / "custom-codex"
        custom_codex.mkdir(parents=True)
        canon_custom_hooks = str((custom_codex.resolve()) / "hooks.json")
        unrelated_post_key = f"{canon_custom_hooks}:post_tool_use:0:0"
        unrelated_post_hash = "sha256:" + ("a" * 64)
        unrelated_toml = (
            'model = "gpt-5-codex"\n'
            'approval_policy = "on-request"\n\n'
            '[sandbox_workspace_write]\n'
            'network_access = true\n\n'
            f'[hooks.state."{unrelated_post_key}"]\n'
            f'trusted_hash = "{unrelated_post_hash}"\n'
        )
        (custom_codex / "config.toml").write_text(unrelated_toml, encoding="utf-8")
        (custom_codex / "hooks.json").write_text(
            json.dumps(
                {
                    "hooks": {
                        "PreToolUse": [
                            {"matcher": "Write", "hooks": [{"type": "command", "command": "/bin/true"}]}
                        ],
                        "PostToolUse": [
                            {"matcher": "Bash", "hooks": [{"type": "command", "command": "/bin/echo done"}]}
                        ],
                    }
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        agy_profile = target_home / ".gemini"
        (agy_profile / "config").mkdir(parents=True)
        (agy_profile / "config" / "GEMINI.md").write_text("# Keep rules\n", encoding="utf-8")
        (agy_profile / "config" / "hooks.json").write_text(
            json.dumps(
                {
                    "lint-gate": {
                        "PostToolUse": [
                            {"matcher": "run_command", "hooks": [{"type": "command", "command": "./lint.sh"}]}
                        ]
                    }
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        codex_env = {"CODEX_HOME": str(custom_codex)}

        # Run 1 from checkout_a, then Run 2 from checkout_a (same checkout -> byte-identical)
        r1 = run_installer(
            ["--home", str(target_home)],
            env_home=env_home,
            tmp_dir=tmp_dir,
            installer_bin=checkout_a / "fullsend-install-hooks",
            extra_env=codex_env,
        )
        self.assertEqual(r1.returncode, 0, r1.stderr)
        snap_after_first = snapshot_directory(target_home)

        r2 = run_installer(
            ["--home", str(target_home)],
            env_home=env_home,
            tmp_dir=tmp_dir,
            installer_bin=checkout_a / "fullsend-install-hooks",
            extra_env=codex_env,
        )
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertEqual(snapshot_directory(target_home), snap_after_first)
        self.assertEqual(snapshot_directory(default_codex), default_codex_before)

        # Run 3 from checkout_b (moved checkout -> re-points in place with zero duplicates or checkout_a refs)
        r3 = run_installer(
            ["--home", str(target_home)],
            env_home=env_home,
            tmp_dir=tmp_dir,
            installer_bin=checkout_b / "fullsend-install-hooks",
            extra_env=codex_env,
        )
        self.assertEqual(r3.returncode, 0, r3.stderr)

        hook_b = str((checkout_b / "fullsend-hook").resolve())
        hook_a = str((checkout_a / "fullsend-hook").resolve())

        for cfg_file in (
            target_home / ".claude" / "settings.json",
            custom_codex / "hooks.json",
            custom_codex / "config.toml",
            agy_profile / "config" / "hooks.json",
        ):
            txt = cfg_file.read_text(encoding="utf-8")
            self.assertNotIn(hook_a, txt)

        claude_after = json.loads((target_home / ".claude" / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(claude_after["alwaysThinkingEnabled"], True)
        self.assertEqual(claude_after["permissions"], {"allow": ["Read"]})
        self.assertEqual(claude_after["hooks"]["PostToolUse"], initial_claude["hooks"]["PostToolUse"])
        self.assertEqual(len(claude_after["hooks"]["PreToolUse"]), 2)
        self.assertEqual(claude_after["hooks"]["PreToolUse"][0], initial_claude["hooks"]["PreToolUse"][0])
        self.assertEqual(
            claude_after["hooks"]["PreToolUse"][1],
            {
                "matcher": "Bash|run_terminal_command",
                "hooks": [{"type": "command", "command": f"{hook_b} --harness claude", "onFailure": "block"}],
            },
        )
        self.assertEqual(
            claude_after["hooks"]["UserPromptSubmit"],
            [{"hooks": [{"type": "command", "command": f"{hook_b} --harness claude"}]}],
        )

        codex_hooks_after = json.loads((custom_codex / "hooks.json").read_text(encoding="utf-8"))
        self.assertEqual(len(codex_hooks_after["hooks"]["PreToolUse"]), 2)
        self.assertEqual(
            codex_hooks_after["hooks"]["PreToolUse"][0],
            {"matcher": "Write", "hooks": [{"type": "command", "command": "/bin/true"}]},
        )
        self.assertEqual(
            codex_hooks_after["hooks"]["PreToolUse"][1],
            {"matcher": "Bash", "hooks": [{"type": "command", "command": f"{hook_b} --harness codex"}]},
        )
        self.assertEqual(
            codex_hooks_after["hooks"]["UserPromptSubmit"],
            [{"hooks": [{"type": "command", "command": f"{hook_b} --harness codex"}]}],
        )
        self.assertEqual(
            codex_hooks_after["hooks"]["PostToolUse"],
            [{"matcher": "Bash", "hooks": [{"type": "command", "command": "/bin/echo done"}]}],
        )

        toml_after = (custom_codex / "config.toml").read_text(encoding="utf-8")
        self.assertTrue(toml_after.startswith(unrelated_toml))
        canon_hooks_json = str((custom_codex.resolve()) / "hooks.json")
        state_blocks = extract_toml_hooks_state_blocks(toml_after)
        self.assertEqual(
            state_blocks,
            {
                unrelated_post_key: unrelated_post_hash,
                f"{canon_hooks_json}:pre_tool_use:1:0": independent_codex_trust_hash(
                    "PreToolUse", "Bash", f"{hook_b} --harness codex"
                ),
                f"{canon_hooks_json}:user_prompt_submit:0:0": independent_codex_trust_hash(
                    "UserPromptSubmit", None, f"{hook_b} --harness codex"
                ),
            },
        )

        agy_after = json.loads((agy_profile / "config" / "hooks.json").read_text(encoding="utf-8"))
        self.assertEqual(
            agy_after,
            {
                "lint-gate": {
                    "PostToolUse": [
                        {"matcher": "run_command", "hooks": [{"type": "command", "command": "./lint.sh"}]}
                    ]
                },
                "full-send": {
                    "PreToolUse": [
                        {
                            "matcher": "run_command",
                            "hooks": [{"type": "command", "command": f"{hook_b} --harness antigravity"}],
                        }
                    ]
                },
            },
        )
        self.assertEqual((agy_profile / "config" / "GEMINI.md").read_text(encoding="utf-8"), "# Keep rules\n")

        # Run 4 from a checkout path containing spaces -> shell-quotes the executable path, updates Codex
        # trusted_hash for that exact command, and executes cleanly through /bin/sh -c without splitting
        spaced_checkout = sandbox / "my checkout"
        spaced_checkout.mkdir(parents=True)
        shutil.copy2(INSTALLER_PATH, spaced_checkout / "fullsend-install-hooks")
        shutil.copy2(HOOK_PATH, spaced_checkout / "fullsend-hook")
        os.chmod(spaced_checkout / "fullsend-install-hooks", 0o755)
        os.chmod(spaced_checkout / "fullsend-hook", 0o755)

        r4 = run_installer(
            ["--home", str(target_home)],
            env_home=env_home,
            tmp_dir=tmp_dir,
            installer_bin=spaced_checkout / "fullsend-install-hooks",
            extra_env=codex_env,
        )
        self.assertEqual(r4.returncode, 0, r4.stderr)
        spaced_hook = str((spaced_checkout / "fullsend-hook").resolve())
        expected_quoted_prefix = f"'{spaced_hook}'"
        claude_spaced = json.loads((target_home / ".claude" / "settings.json").read_text(encoding="utf-8"))
        claude_spaced_cmd = claude_spaced["hooks"]["PreToolUse"][1]["hooks"][0]["command"]
        self.assertEqual(claude_spaced_cmd, f"{expected_quoted_prefix} --harness claude")
        codex_spaced = json.loads((custom_codex / "hooks.json").read_text(encoding="utf-8"))
        codex_spaced_cmd = codex_spaced["hooks"]["PreToolUse"][1]["hooks"][0]["command"]
        self.assertEqual(codex_spaced_cmd, f"{expected_quoted_prefix} --harness codex")
        agy_spaced = json.loads((agy_profile / "config" / "hooks.json").read_text(encoding="utf-8"))
        agy_spaced_cmd = agy_spaced["full-send"]["PreToolUse"][0]["hooks"][0]["command"]
        self.assertEqual(agy_spaced_cmd, f"{expected_quoted_prefix} --harness antigravity")
        self.assertEqual(
            extract_toml_hooks_state_blocks((custom_codex / "config.toml").read_text(encoding="utf-8")),
            {
                unrelated_post_key: unrelated_post_hash,
                f"{canon_hooks_json}:pre_tool_use:1:0": independent_codex_trust_hash(
                    "PreToolUse", "Bash", codex_spaced_cmd
                ),
                f"{canon_hooks_json}:user_prompt_submit:0:0": independent_codex_trust_hash(
                    "UserPromptSubmit", None, f"{expected_quoted_prefix} --harness codex"
                ),
            },
        )
        sh_probe = subprocess.run(
            ["/bin/sh", "-c", agy_spaced_cmd],
            input='{"hook_event_name":"PreToolUse","tool_name":"run_command","tool_input":{"CommandLine":"echo ok"}}',
            cwd=str(REPO_ROOT),
            env={
                "PATH": "/usr/bin:/bin",
                "HOME": str(target_home),
                "TMPDIR": str(tmp_dir),
                "T3CODE_MANAGED": "1",
                "T3CODE_THREAD_ID": "thr-unmarked-spaced",
            },
            capture_output=True,
            text=True,
        )
        self.assertEqual(sh_probe.returncode, 0, sh_probe.stderr)
        self.assertEqual(json.loads(sh_probe.stdout), {"decision": "allow"})

    def test_codex_pinned_trusted_hash_and_shadow_home_outcomes(self) -> None:
        # 1. Verify pinned vectors in codex_trust.json independently
        pinned = json.loads((FIXTURES_DIR / "codex_trust.json").read_text(encoding="utf-8"))
        for vec in pinned["vectors"]:
            recomputed = independent_codex_trust_hash(
                vec["event"],
                vec["matcher"],
                vec["handler"]["command"],
            )
            self.assertEqual(recomputed, vec["expected_trusted_hash"])
            canon_digest = "sha256:" + hashlib.sha256(vec["expected_canonical_json"].encode("utf-8")).hexdigest()
            self.assertEqual(canon_digest, vec["expected_trusted_hash"])

        # 2. Exercise absent, in-sync (symlink + equal copy), stale, and missing shadow homes
        sandbox, target_home, env_home, tmp_dir = make_isolated_sandbox(self)
        codex_dir = target_home / ".codex"
        codex_dir.mkdir(parents=True)
        resolved_hook = str(HOOK_PATH.resolve())
        codex_cmd = f"{resolved_hook} --harness codex"

        # Outcome (a): shadow home absent (default T3 discovery) -> reports absent and exits 0
        default_shadow = target_home / ".t3" / "userdata" / "providers" / "codex" / "codex-managed" / "shadow"
        res_absent = run_installer(["--home", str(target_home)], env_home=env_home, tmp_dir=tmp_dir)
        self.assertEqual(res_absent.returncode, 0, res_absent.stderr)
        self.assertIn("no shadow home exists", (res_absent.stdout + res_absent.stderr).lower())
        self.assertFalse(default_shadow.exists())

        canon_hooks_path = str((codex_dir.resolve()) / "hooks.json")
        state_blocks = extract_toml_hooks_state_blocks((codex_dir / "config.toml").read_text(encoding="utf-8"))
        self.assertEqual(
            state_blocks,
            {
                f"{canon_hooks_path}:pre_tool_use:0:0": independent_codex_trust_hash("PreToolUse", "Bash", codex_cmd),
                f"{canon_hooks_path}:user_prompt_submit:0:0": independent_codex_trust_hash(
                    "UserPromptSubmit", None, codex_cmd
                ),
            },
        )

        # Outcome (b1): shadow home in sync via symlinks (default T3 discovery)
        default_shadow.mkdir(parents=True)
        os.symlink(codex_dir / "hooks.json", default_shadow / "hooks.json")
        os.symlink(codex_dir / "config.toml", default_shadow / "config.toml")
        snap_sym = snapshot_directory(default_shadow)
        res_sym = run_installer(["--home", str(target_home)], env_home=env_home, tmp_dir=tmp_dir)
        self.assertEqual(res_sym.returncode, 0, res_sym.stderr)
        self.assertEqual(snapshot_directory(default_shadow), snap_sym)

        # Outcome (b2): shadow home in sync via equal copy (--codex-shadow-home explicit)
        explicit_shadow = sandbox / "explicit_shadow"
        explicit_shadow.mkdir(parents=True)
        shutil.copy2(codex_dir / "hooks.json", explicit_shadow / "hooks.json")
        shutil.copy2(codex_dir / "config.toml", explicit_shadow / "config.toml")
        snap_copy = snapshot_directory(explicit_shadow)
        res_copy = run_installer(
            ["--home", str(target_home), "--codex-shadow-home", str(explicit_shadow)],
            env_home=env_home,
            tmp_dir=tmp_dir,
        )
        self.assertEqual(res_copy.returncode, 0, res_copy.stderr)
        self.assertEqual(snapshot_directory(explicit_shadow), snap_copy)

        # Outcome (c1): shadow home with missing files -> finishes Antigravity wiring, names missing files, exits non-zero, never modifies shadow
        missing_shadow = sandbox / "missing_shadow"
        missing_shadow.mkdir(parents=True)
        agy_agent = target_home / ".t3" / "userdata" / "providers" / "antigravity" / "agent-1"
        (agy_agent / "config").mkdir(parents=True)
        (agy_agent / "config" / "mcp_config.json").write_text("{}", encoding="utf-8")
        snap_missing = snapshot_directory(missing_shadow)

        res_missing = run_installer(
            ["--home", str(target_home), "--codex-shadow-home", str(missing_shadow)],
            env_home=env_home,
            tmp_dir=tmp_dir,
        )
        self.assertEqual(res_missing.returncode, 1)
        combined_missing = res_missing.stdout + "\n" + res_missing.stderr
        self.assertIn(str(missing_shadow / "hooks.json"), combined_missing)
        self.assertIn(str(missing_shadow / "config.toml"), combined_missing)
        self.assertEqual(snapshot_directory(missing_shadow), snap_missing)
        # Verify later Antigravity wiring still completed despite shadow failure
        self.assertEqual(
            json.loads((agy_agent / "config" / "hooks.json").read_text(encoding="utf-8")),
            {
                "full-send": {
                    "PreToolUse": [
                        {
                            "matcher": "run_command",
                            "hooks": [{"type": "command", "command": f"{resolved_hook} --harness antigravity"}],
                        }
                    ]
                }
            },
        )

        # Outcome (c2): shadow home with stale content -> names stale file, exits non-zero, never modifies shadow
        stale_shadow = sandbox / "stale_shadow"
        stale_shadow.mkdir(parents=True)
        (stale_shadow / "hooks.json").write_text(
            json.dumps(
                {
                    "hooks": {
                        "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "/old/fullsend-hook --harness codex"}]}],
                        "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "/old/fullsend-hook --harness codex"}]}],
                    }
                }
            ),
            encoding="utf-8",
        )
        (stale_shadow / "config.toml").write_text('model = "gpt-5"\n', encoding="utf-8")
        snap_stale = snapshot_directory(stale_shadow)

        res_stale = run_installer(
            ["--home", str(target_home), "--codex-shadow-home", str(stale_shadow)],
            env_home=env_home,
            tmp_dir=tmp_dir,
        )
        self.assertEqual(res_stale.returncode, 1)
        combined_stale = res_stale.stdout + "\n" + res_stale.stderr
        self.assertIn(str(stale_shadow / "hooks.json"), combined_stale)
        self.assertIn(str(stale_shadow / "config.toml"), combined_stale)
        self.assertEqual(snapshot_directory(stale_shadow), snap_stale)

    def test_antigravity_agent_vs_helper_profiles_and_explicit_override(self) -> None:
        sandbox, target_home, env_home, tmp_dir = make_isolated_sandbox(self)
        resolved_hook = str(HOOK_PATH.resolve())
        expected_cmd = f"{resolved_hook} --harness antigravity"

        # Standalone without hooks.json or mcp_config.json -> left untouched
        standalone_helper_like = target_home / ".gemini"
        (standalone_helper_like / "config").mkdir(parents=True)
        (standalone_helper_like / "config" / "GEMINI.md").write_text("# user rules\n", encoding="utf-8")
        standalone_before = snapshot_directory(standalone_helper_like / "config")

        # T3 profiles: 2 agent profiles (one with mcp_config.json, one with hooks.json) + 1 helper profile (neither)
        t3_root = target_home / ".t3" / "userdata" / "providers" / "antigravity"
        agent_mcp = t3_root / "profile-agent-mcp"
        (agent_mcp / "config").mkdir(parents=True)
        (agent_mcp / "config" / "mcp_config.json").write_text("", encoding="utf-8")

        agent_hooks = t3_root / "profile-agent-hooks"
        (agent_hooks / "config").mkdir(parents=True)
        (agent_hooks / "config" / "hooks.json").write_text("{}", encoding="utf-8")

        helper_profile = t3_root / "profile-text-helper"
        (helper_profile / "config").mkdir(parents=True)
        (helper_profile / "config" / "config.json").write_text('{"plugins":{}}\n', encoding="utf-8")
        helper_before = snapshot_directory(helper_profile / "config")

        # Explicit profile WITHOUT hooks.json or mcp_config.json -> ALWAYS written
        explicit_profile = sandbox / "explicit-agy-profile"
        (explicit_profile / "config").mkdir(parents=True)

        proc = run_installer(
            ["--home", str(target_home), "--antigravity-profile", str(explicit_profile)],
            env_home=env_home,
            tmp_dir=tmp_dir,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        # Helper profile and unconfigured standalone remain untouched
        self.assertEqual(snapshot_directory(helper_profile / "config"), helper_before)
        self.assertFalse((helper_profile / "config" / "hooks.json").exists())
        self.assertEqual(snapshot_directory(standalone_helper_like / "config"), standalone_before)
        self.assertFalse((standalone_helper_like / "config" / "hooks.json").exists())

        expected_hooks_doc = {
            "full-send": {
                "PreToolUse": [
                    {
                        "matcher": "run_command",
                        "hooks": [{"type": "command", "command": expected_cmd}],
                    }
                ]
            }
        }
        for wired_dir in (agent_mcp, agent_hooks, explicit_profile):
            hooks_file = wired_dir / "config" / "hooks.json"
            self.assertTrue(hooks_file.is_file(), f"Expected hooks.json in {wired_dir}")
            parsed = json.loads(hooks_file.read_text(encoding="utf-8"))
            self.assertEqual(parsed, expected_hooks_doc)

        # Now add mcp_config.json to standalone and re-run -> standalone becomes eligible and gets wired
        (standalone_helper_like / "config" / "mcp_config.json").write_text("{}", encoding="utf-8")
        proc2 = run_installer(["--home", str(target_home)], env_home=env_home, tmp_dir=tmp_dir)
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        self.assertEqual(
            json.loads((standalone_helper_like / "config" / "hooks.json").read_text(encoding="utf-8")),
            expected_hooks_doc,
        )
        self.assertEqual(snapshot_directory(helper_profile / "config"), helper_before)

        # Relative --antigravity-profile, --codex-shadow-home, and CODEX_HOME resolve beneath --home (not cwd)
        rel_agy = target_home / "rel-agent"
        (rel_agy / "config").mkdir(parents=True)
        rel_codex = target_home / "rel-codex"
        rel_codex.mkdir(parents=True)
        proc_rel_boot = run_installer(
            ["--home", str(target_home), "--antigravity-profile", "rel-agent"],
            env_home=env_home,
            tmp_dir=tmp_dir,
            extra_env={"CODEX_HOME": "rel-codex"},
        )
        self.assertEqual(proc_rel_boot.returncode, 0, proc_rel_boot.stderr)
        self.assertEqual(
            json.loads((rel_agy / "config" / "hooks.json").read_text(encoding="utf-8")),
            expected_hooks_doc,
        )
        expected_codex_cmd = f"{resolved_hook} --harness codex"
        self.assertEqual(
            json.loads((rel_codex / "hooks.json").read_text(encoding="utf-8")),
            {
                "hooks": {
                    "UserPromptSubmit": [
                        {"hooks": [{"type": "command", "command": expected_codex_cmd}]}
                    ],
                    "PreToolUse": [
                        {"matcher": "Bash", "hooks": [{"type": "command", "command": expected_codex_cmd}]}
                    ],
                }
            },
        )
        rel_shadow = target_home / "rel-shadow"
        rel_shadow.mkdir(parents=True)
        shutil.copy2(rel_codex / "hooks.json", rel_shadow / "hooks.json")
        shutil.copy2(rel_codex / "config.toml", rel_shadow / "config.toml")
        proc_rel_shadow = run_installer(
            ["--home", str(target_home), "--codex-shadow-home", "rel-shadow"],
            env_home=env_home,
            tmp_dir=tmp_dir,
            extra_env={"CODEX_HOME": "rel-codex"},
        )
        self.assertEqual(proc_rel_shadow.returncode, 0, proc_rel_shadow.stderr)


if __name__ == "__main__":
    unittest.main()
