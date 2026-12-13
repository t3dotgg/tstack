from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import unittest
import uuid
from pathlib import Path

from test_fullsend_hook import (
    assert_protocol_allow,
    assert_protocol_block,
    init_local_repo,
    load_fixture,
    make_sandbox,
    run_hook,
    substitute_obj,
    write_t3_state,
)


class FullsendHookJourneyTest(unittest.TestCase):
    def test_end_to_end_fullsend_hook_journey(self) -> None:
        sandbox, home_dir, state_dir, repo_dir = make_sandbox(self)
        claude = load_fixture("claude")
        codex = load_fixture("codex")
        grok = load_fixture("grok")
        agy = load_fixture("antigravity")

        def render(tmpl: dict, **extra: str) -> str:
            mapping = {"$HOME": str(home_dir), "$REPO": str(repo_dir)}
            mapping.update(extra)
            return json.dumps(substitute_obj(tmpl, mapping))

        # 1. Outside-T3 full lifecycle on Claude + Grok (both via --harness claude)
        for fx in (claude, grok):
            # Initially unmarked: gh pr create is allowed
            assert_protocol_allow(
                self,
                "claude",
                run_hook("claude", render(fx["pre_tool_use_shell"], **{"$CMD": "gh pr create --fill"}), home_dir, repo_dir, state_dir=state_dir, path_override="/usr/bin:/bin"),
            )
            # Human submits standalone "full send": creates 0700/0600 mark
            assert_protocol_allow(
                self,
                "claude",
                run_hook("claude", render(fx["user_prompt_submit"], **{"$PROMPT": "Full send.\nShip this change."}), home_dir, repo_dir, state_dir=state_dir, path_override="/usr/bin:/bin"),
            )
            hs_dir = state_dir / "hook-sessions"
            self.assertEqual(stat.S_IMODE(hs_dir.stat().st_mode), 0o700)
            recorded_sids = [
                json.loads(p.read_text(encoding="utf-8"))["sessionId"]
                for p in sorted(hs_dir.glob("*.json"))
            ]
            self.assertEqual(recorded_sids, [fx["session_id"]])

            # Blocked commands are denied with scripts/fullsend start guidance; safe commands pass
            assert_protocol_block(
                self,
                "claude",
                run_hook("claude", render(fx["pre_tool_use_shell"], **{"$CMD": "gh pr merge 7 --squash"}), home_dir, repo_dir, state_dir=state_dir, path_override="/usr/bin:/bin"),
                require_redirect=True,
            )
            assert_protocol_allow(
                self,
                "claude",
                run_hook("claude", render(fx["pre_tool_use_shell"], **{"$CMD": "git push origin feat/ok"}), home_dir, repo_dir, state_dir=state_dir, path_override="/usr/bin:/bin"),
            )

            # Completing a qualifying root outside-T3 run clears the mark automatically
            run_dir = state_dir / "runs" / f"fs-done-{fx['session_id']}"
            run_dir.mkdir(parents=True, exist_ok=True)
            (run_dir / "journal.jsonl").write_text(
                "\n".join([
                    json.dumps({"seq": 1, "ts": "2099-01-01T00:00:00.000Z", "type": "run_created", "payload": {}}),
                    json.dumps({"seq": 2, "ts": "2099-01-01T00:05:00.000Z", "type": "run_completed", "payload": {}}),
                ]) + "\n",
                encoding="utf-8",
            )
            assert_protocol_allow(
                self,
                "claude",
                run_hook("claude", render(fx["pre_tool_use_shell"], **{"$CMD": "gh pr create --fill"}), home_dir, repo_dir, state_dir=state_dir, path_override="/usr/bin:/bin"),
            )
            shutil.rmtree(run_dir)

        # 2. Inside-T3 lifecycle on Codex (by-session symlink) and Antigravity (explicit deny JSON)
        write_t3_state(home_dir, "thr-journey.json", json.dumps({"fullSend": True, "role": None, "runId": "fs-j1", "status": "started"}))
        codex_link = home_dir / ".t3" / "fullsend" / "by-session" / f"{codex['session_id']}.json"
        codex_link.parent.mkdir(parents=True, exist_ok=True)
        os.symlink("../thr-journey.json", codex_link)

        assert_protocol_block(
            self,
            "codex",
            run_hook("codex", render(codex["pre_tool_use_shell"], **{"$CMD": "git push origin HEAD:main"}), home_dir, repo_dir, {"T3CODE_MANAGED": "1"}, path_override="/usr/bin:/bin"),
            require_redirect=True,
        )
        assert_protocol_block(
            self,
            "antigravity",
            run_hook("antigravity", render(agy["pre_tool_use_shell"], **{"$CMD": "gh api -X POST repos/o/r/pulls"}), home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-journey"}, path_override="/usr/bin:/bin"),
            require_redirect=True,
        )
        # T3 marks thread completed/unmarked -> both harnesses allow again
        write_t3_state(home_dir, "thr-journey.json", json.dumps({"fullSend": False, "role": None, "runId": "fs-j1", "status": "completed"}))
        assert_protocol_allow(
            self,
            "codex",
            run_hook("codex", render(codex["pre_tool_use_shell"], **{"$CMD": "git push origin HEAD:main"}), home_dir, repo_dir, {"T3CODE_MANAGED": "1"}, path_override="/usr/bin:/bin"),
        )
        assert_protocol_allow(
            self,
            "antigravity",
            run_hook("antigravity", render(agy["pre_tool_use_shell"], **{"$CMD": "gh api -X POST repos/o/r/pulls"}), home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-journey"}, path_override="/usr/bin:/bin"),
        )


if __name__ == "__main__":
    unittest.main()
