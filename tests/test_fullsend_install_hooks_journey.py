from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from typing import Any, Dict

_TESTS_DIR = str(Path(__file__).resolve().parent)
if _TESTS_DIR not in sys.path:
    sys.path.insert(0, _TESTS_DIR)

from test_fullsend_install_hooks import (
    FIXTURES_DIR,
    HOOK_PATH,
    make_isolated_sandbox,
    run_installer,
    snapshot_directory,
)


def substitute_fixture(val: Any, mapping: Dict[str, str]) -> Any:
    if isinstance(val, str):
        out = val
        for k, v in mapping.items():
            out = out.replace(k, v)
        return out
    if isinstance(val, list):
        return [substitute_fixture(x, mapping) for x in val]
    if isinstance(val, dict):
        return {k: substitute_fixture(v, mapping) for k, v in val.items()}
    return val


def init_git_repo(repo_dir: Path, home_dir: Path, tmp_dir: Path) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home_dir),
        "TMPDIR": str(tmp_dir),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
    }
    subprocess.run(["git", "init", "-q", str(repo_dir)], env=env, check=True)
    subprocess.run(["git", "-C", str(repo_dir), "symbolic-ref", "HEAD", "refs/heads/main"], env=env, check=True)
    subprocess.run(
        ["git", "-C", str(repo_dir), "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
        env=env,
        check=True,
    )


class FullsendInstallHooksJourneyTest(unittest.TestCase):
    def test_end_to_end_install_and_enforce_across_harnesses(self) -> None:
        sandbox, target_home, env_home, tmp_dir = make_isolated_sandbox(self)
        repo_dir = sandbox / "repo"
        init_git_repo(repo_dir, target_home, tmp_dir)

        # Prepare multi-harness layout under target_home (Codex + T3 shadow, Antigravity agent + helper)
        codex_home = target_home / ".codex"
        codex_home.mkdir(parents=True)

        agy_agent = target_home / ".t3" / "userdata" / "providers" / "antigravity" / "main-agent"
        (agy_agent / "config").mkdir(parents=True)
        (agy_agent / "config" / "mcp_config.json").write_text("{}", encoding="utf-8")

        agy_helper = target_home / ".t3" / "userdata" / "providers" / "antigravity" / "text-helper"
        (agy_helper / "config").mkdir(parents=True)
        (agy_helper / "config" / "GEMINI.md").write_text("helper", encoding="utf-8")
        helper_before = snapshot_directory(agy_helper / "config")

        # Install hooks across all harnesses with minimal PATH and isolated HOME
        install_res = run_installer(["--home", str(target_home)], env_home=env_home, tmp_dir=tmp_dir, minimal_path=True)
        self.assertEqual(install_res.returncode, 0, install_res.stderr)
        self.assertEqual(list(env_home.iterdir()), [])
        self.assertEqual(snapshot_directory(agy_helper / "config"), helper_before)

        # Materialise T3 symlinked Codex shadow home and verify second run succeeds with zero changes
        shadow_dir = target_home / ".t3" / "userdata" / "providers" / "codex" / "codex-managed" / "shadow"
        shadow_dir.mkdir(parents=True)
        os.symlink(codex_home / "hooks.json", shadow_dir / "hooks.json")
        os.symlink(codex_home / "config.toml", shadow_dir / "config.toml")
        second_res = run_installer(["--home", str(target_home)], env_home=env_home, tmp_dir=tmp_dir, minimal_path=True)
        self.assertEqual(second_res.returncode, 0, second_res.stderr)

        # Extract the exact registered PreToolUse commands from the written harness configs
        claude_cfg = json.loads((target_home / ".claude" / "settings.json").read_text(encoding="utf-8"))
        codex_cfg = json.loads((codex_home / "hooks.json").read_text(encoding="utf-8"))
        agy_cfg = json.loads((agy_agent / "config" / "hooks.json").read_text(encoding="utf-8"))

        resolved_hook = str(HOOK_PATH.resolve())
        registered_pre_cmds = {
            "claude": claude_cfg["hooks"]["PreToolUse"][0]["hooks"][0]["command"],
            "grok": claude_cfg["hooks"]["PreToolUse"][0]["hooks"][0]["command"],
            "codex": codex_cfg["hooks"]["PreToolUse"][0]["hooks"][0]["command"],
            "antigravity": agy_cfg["full-send"]["PreToolUse"][0]["hooks"][0]["command"],
        }
        self.assertEqual(registered_pre_cmds["claude"], f"{resolved_hook} --harness claude")
        self.assertEqual(registered_pre_cmds["codex"], f"{resolved_hook} --harness codex")
        self.assertEqual(registered_pre_cmds["antigravity"], f"{resolved_hook} --harness antigravity")

        t3_state_dir = target_home / ".t3" / "fullsend"
        t3_state_dir.mkdir(parents=True, exist_ok=True)
        marked_thread = "thr-marked-journey"
        (t3_state_dir / f"{marked_thread}.json").write_text(
            json.dumps({"fullSend": True, "role": None, "runId": None, "status": None}),
            encoding="utf-8",
        )

        # Execute each harness's registered command via /bin/sh -c with its fixture payload
        for harness in ("claude", "grok", "codex", "antigravity"):
            fx = json.loads((FIXTURES_DIR / f"{harness}.json").read_text(encoding="utf-8"))
            payload = json.dumps(
                substitute_fixture(
                    fx["pre_tool_use_shell"],
                    {
                        "$HOME": str(target_home),
                        "$REPO": str(repo_dir),
                        "$CMD": "gh pr create --title test",
                    },
                )
            )
            cmd_str = registered_pre_cmds[harness]

            # Marked thread -> blocked with exact merged-hook protocol output
            marked_proc = subprocess.run(
                ["/bin/sh", "-c", cmd_str],
                input=payload,
                cwd=str(repo_dir),
                env={
                    "PATH": "/usr/bin:/bin",
                    "HOME": str(target_home),
                    "TMPDIR": str(tmp_dir),
                    "T3CODE_MANAGED": "1",
                    "T3CODE_THREAD_ID": marked_thread,
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(marked_proc.returncode, 0, marked_proc.stderr)
            marked_out = json.loads(marked_proc.stdout)
            if harness == "antigravity":
                self.assertEqual(set(marked_out.keys()), {"decision", "reason"})
                self.assertEqual(marked_out["decision"], "deny")
                self.assertIn("scripts/fullsend start", marked_out["reason"])
            else:
                self.assertEqual(set(marked_out.keys()), {"hookSpecificOutput"})
                hso = marked_out["hookSpecificOutput"]
                self.assertEqual(
                    set(hso.keys()),
                    {"hookEventName", "permissionDecision", "permissionDecisionReason"},
                )
                self.assertEqual(hso["hookEventName"], "PreToolUse")
                self.assertEqual(hso["permissionDecision"], "deny")
                self.assertIn("scripts/fullsend start", hso["permissionDecisionReason"])

            # Unmarked thread -> allowed with exact merged-hook protocol output
            unmarked_proc = subprocess.run(
                ["/bin/sh", "-c", cmd_str],
                input=payload,
                cwd=str(repo_dir),
                env={
                    "PATH": "/usr/bin:/bin",
                    "HOME": str(target_home),
                    "TMPDIR": str(tmp_dir),
                    "T3CODE_MANAGED": "1",
                    "T3CODE_THREAD_ID": "thr-unmarked-journey",
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(unmarked_proc.returncode, 0, unmarked_proc.stderr)
            if harness == "antigravity":
                self.assertEqual(json.loads(unmarked_proc.stdout), {"decision": "allow"})
            else:
                self.assertEqual(unmarked_proc.stdout, "")


if __name__ == "__main__":
    unittest.main()
