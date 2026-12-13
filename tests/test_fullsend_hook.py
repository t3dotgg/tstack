from __future__ import annotations

import datetime
import json
import os
import shutil
import stat
import subprocess
import unittest
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
HOOK_PATH = REPO_ROOT / "skills" / "full-send" / "scripts" / "fullsend-hook"
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures" / "fullsend_hook"
SCRATCH_ROOT = REPO_ROOT / ".scratch"

HARNESS_FIXTURES = ("claude", "codex", "grok", "antigravity")
STRIPPED_ENV_KEYS = (
    "T3CODE_MANAGED",
    "T3CODE_THREAD_ID",
    "FULLSEND_RUN_ID",
    "FULLSEND_STATE_DIR",
)


def load_fixture(name: str) -> dict:
    return json.loads((FIXTURES_DIR / f"{name}.json").read_text(encoding="utf-8"))


def substitute_obj(obj, mapping: dict[str, str]):
    if isinstance(obj, str):
        out = obj
        for k, v in mapping.items():
            out = out.replace(k, v)
        return out
    if isinstance(obj, list):
        return [substitute_obj(x, mapping) for x in obj]
    if isinstance(obj, dict):
        return {k: substitute_obj(v, mapping) for k, v in obj.items()}
    return obj


def init_local_repo(
    repo_dir: Path,
    home_dir: Path,
    current_branch: str = "main",
    origin_head: str | None = "main",
) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    git_env = {k: v for k, v in os.environ.items() if k not in STRIPPED_ENV_KEYS}
    git_env["HOME"] = str(home_dir)
    git_env["XDG_CONFIG_HOME"] = str(home_dir / ".config")
    git_env["GIT_CONFIG_NOSYSTEM"] = "1"
    git_env["GIT_CONFIG_GLOBAL"] = "/dev/null"
    subprocess.run(["git", "init", "-q", str(repo_dir)], env=git_env, check=True)
    subprocess.run(
        ["git", "-C", str(repo_dir), "symbolic-ref", "HEAD", f"refs/heads/{current_branch}"],
        env=git_env,
        check=True,
    )
    if origin_head is not None:
        subprocess.run(
            [
                "git",
                "-C",
                str(repo_dir),
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                f"refs/remotes/origin/{origin_head}",
            ],
            env=git_env,
            check=True,
        )


def restore_perms(path: Path) -> None:
    if not path.exists() and not path.is_symlink():
        return
    if path.is_symlink():
        return
    if path.is_dir():
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass
        for child in path.iterdir():
            restore_perms(child)
    else:
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def make_sandbox(testcase: unittest.TestCase) -> tuple[Path, Path, Path, Path]:
    SCRATCH_ROOT.mkdir(parents=True, exist_ok=True)
    sandbox = SCRATCH_ROOT / f"test-hook-{os.getpid()}-{uuid.uuid4().hex[:10]}"
    home_dir = sandbox / "home"
    state_dir = sandbox / "state"
    repo_dir = sandbox / "repo"
    home_dir.mkdir(parents=True, exist_ok=True)
    init_local_repo(repo_dir, home_dir, current_branch="main", origin_head="main")

    def cleanup() -> None:
        restore_perms(sandbox)
        shutil.rmtree(sandbox, ignore_errors=True)

    testcase.addCleanup(cleanup)
    return sandbox, home_dir, state_dir, repo_dir


def run_hook(
    harness_arg: str,
    stdin_text: str,
    home_dir: Path,
    cwd: Path,
    extra_env: dict[str, str] | None = None,
    state_dir: Path | None = None,
    path_override: str | None = None,
) -> subprocess.CompletedProcess[str]:
    env = {k: v for k, v in os.environ.items() if k not in STRIPPED_ENV_KEYS}
    env["HOME"] = str(home_dir)
    if path_override is not None:
        env["PATH"] = path_override
    if state_dir is not None:
        env["FULLSEND_STATE_DIR"] = str(state_dir)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [str(HOOK_PATH), "--harness", harness_arg],
        input=stdin_text,
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )


def assert_protocol_block(
    testcase: unittest.TestCase,
    harness_arg: str,
    proc: subprocess.CompletedProcess[str],
    require_redirect: bool = False,
) -> str:
    testcase.assertEqual(proc.returncode, 0, f"expected exit 0, got {proc.returncode}: stderr={proc.stderr!r}")
    data = json.loads(proc.stdout)
    testcase.assertIsInstance(data, dict)
    if harness_arg == "antigravity":
        testcase.assertEqual(data.get("decision"), "deny")
        reason = data.get("reason")
        testcase.assertIsInstance(reason, str)
        testcase.assertNotEqual(reason.strip(), "")
    elif harness_arg == "claude":
        hso = data.get("hookSpecificOutput")
        testcase.assertIsInstance(hso, dict)
        testcase.assertEqual(hso.get("hookEventName"), "PreToolUse")
        testcase.assertEqual(hso.get("permissionDecision"), "deny")
        reason = hso.get("permissionDecisionReason")
        testcase.assertIsInstance(reason, str)
        testcase.assertNotEqual(reason.strip(), "")
    elif harness_arg == "codex":
        for forbidden in ("continue", "stopReason", "suppressOutput"):
            testcase.assertNotIn(forbidden, data)
        hso = data.get("hookSpecificOutput")
        testcase.assertIsInstance(hso, dict)
        testcase.assertEqual(hso.get("hookEventName"), "PreToolUse")
        testcase.assertEqual(hso.get("permissionDecision"), "deny")
        reason = hso.get("permissionDecisionReason")
        testcase.assertIsInstance(reason, str)
        testcase.assertNotEqual(reason.strip(), "")
    else:
        testcase.fail(f"unexpected harness_arg: {harness_arg}")
    if require_redirect:
        testcase.assertIn("scripts/fullsend start", reason)
    return reason


def assert_protocol_allow(
    testcase: unittest.TestCase,
    harness_arg: str,
    proc: subprocess.CompletedProcess[str],
) -> None:
    testcase.assertEqual(proc.returncode, 0, f"expected exit 0, got {proc.returncode}: stderr={proc.stderr!r}")
    if harness_arg == "antigravity":
        data = json.loads(proc.stdout)
        testcase.assertEqual(data, {"decision": "allow"})
    else:
        testcase.assertEqual(proc.stdout.strip(), "")


def write_t3_state(home_dir: Path, rel_path: str, content: str, unreadable: bool = False) -> Path:
    target = home_dir / ".t3" / "fullsend" / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    if unreadable:
        os.chmod(target, 0o000)
    return target


class FullsendHookTests(unittest.TestCase):
    def test_t3_state_lookup_precedence_and_contract(self) -> None:
        sandbox, home_dir, state_dir, repo_dir = make_sandbox(self)
        claude = load_fixture("claude")
        codex = load_fixture("codex")
        grok = load_fixture("grok")
        agy = load_fixture("antigravity")

        def shell_payload(fx: dict, cmd: str = "gh pr create --title t") -> str:
            return json.dumps(
                substitute_obj(
                    fx["pre_tool_use_shell"],
                    {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$CMD": cmd},
                )
            )

        # Primary marked (fullSend=true) blocks
        write_t3_state(home_dir, "thr-marked.json", json.dumps({"fullSend": True, "role": None, "runId": None, "status": None}))
        proc = run_hook("claude", shell_payload(claude), home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-marked"})
        assert_protocol_block(self, "claude", proc, require_redirect=True)

        # Primary tagged (role non-empty, fullSend=false) blocks even if FULLSEND_RUN_ID is set inside T3
        write_t3_state(home_dir, "thr-tagged.json", json.dumps({"fullSend": False, "role": "builder", "runId": "fs-1", "status": "started"}))
        proc = run_hook(
            "claude",
            shell_payload(grok),
            home_dir,
            repo_dir,
            {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-tagged", "FULLSEND_RUN_ID": "fs-1"},
        )
        assert_protocol_block(self, "claude", proc, require_redirect=True)

        # Primary unmarked overrides marked by-session symlink (primary is authoritative)
        write_t3_state(home_dir, "thr-unmarked.json", json.dumps({"fullSend": False, "role": None, "runId": None, "status": None}))
        by_sess = home_dir / ".t3" / "fullsend" / "by-session" / f"{claude['session_id']}.json"
        by_sess.parent.mkdir(parents=True, exist_ok=True)
        os.symlink("../thr-marked.json", by_sess)
        proc = run_hook("claude", shell_payload(claude), home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-unmarked"})
        assert_protocol_allow(self, "claude", proc)

        # Missing primary falls back to by-session symlink (Codex)
        codex_link = home_dir / ".t3" / "fullsend" / "by-session" / f"{codex['session_id']}.json"
        os.symlink("../thr-marked.json", codex_link)
        proc = run_hook("codex", shell_payload(codex), home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-missing"})
        assert_protocol_block(self, "codex", proc, require_redirect=True)

        # Unset T3CODE_THREAD_ID uses by-session symlink; dangling symlink counts as missing (unmarked)
        dangling_link = home_dir / ".t3" / "fullsend" / "by-session" / f"{agy['session_id']}.json"
        os.symlink("../does-not-exist.json", dangling_link)
        proc = run_hook("antigravity", shell_payload(agy), home_dir, repo_dir, {"T3CODE_MANAGED": "1"})
        assert_protocol_allow(self, "antigravity", proc)

        # Missing primary and missing by-session means unmarked
        proc = run_hook("claude", shell_payload(grok), home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-none"})
        assert_protocol_allow(self, "claude", proc)

        # Unreadable, invalid JSON, and off-contract state files block (including Antigravity explicit deny)
        write_t3_state(home_dir, "thr-unreadable.json", '{"fullSend":false,"role":null,"runId":null,"status":null}', unreadable=True)
        write_t3_state(home_dir, "thr-badjson.json", "{broken json")
        write_t3_state(home_dir, "thr-offcontract.json", json.dumps({"fullSend": "yes", "role": None, "runId": None, "status": None}))
        for tid in ("thr-unreadable", "thr-badjson", "thr-offcontract"):
            with self.subTest(t3_error_state=tid):
                proc_ag = run_hook("antigravity", shell_payload(agy), home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": tid})
                assert_protocol_block(self, "antigravity", proc_ag)

        # Inside T3: UserPromptSubmit is a no-op and outside-T3 marks are ignored
        prompt_payload = json.dumps(
            substitute_obj(
                claude["user_prompt_submit"],
                {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$PROMPT": "Full send."},
            )
        )
        proc = run_hook("claude", prompt_payload, home_dir, repo_dir, {"T3CODE_MANAGED": "1"}, state_dir=state_dir)
        assert_protocol_allow(self, "claude", proc)
        self.assertFalse((state_dir / "hook-sessions").exists())

        # Pre-create an outside-T3 mark via outside-T3 prompt, then confirm T3 ignores it
        proc = run_hook("claude", prompt_payload, home_dir, repo_dir, {}, state_dir=state_dir)
        assert_protocol_allow(self, "claude", proc)
        recorded_sids = [
            json.loads(p.read_text(encoding="utf-8"))["sessionId"]
            for p in sorted((state_dir / "hook-sessions").glob("*.json"))
        ]
        self.assertEqual(recorded_sids, [claude["session_id"]])
        proc = run_hook("claude", shell_payload(claude), home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-unmarked"}, state_dir=state_dir)
        assert_protocol_allow(self, "claude", proc)

    def test_blocked_commands_and_allowed_lookalikes_across_harnesses(self) -> None:
        sandbox, home_dir, _state_dir, repo_dir = make_sandbox(self)
        other_repo = sandbox / "other-repo"
        init_local_repo(other_repo, home_dir, current_branch="trunk", origin_head="trunk")
        fallback_repo = sandbox / "fallback-repo"
        init_local_repo(fallback_repo, home_dir, current_branch="master", origin_head=None)
        feat_repo = sandbox / "feat-repo"
        init_local_repo(feat_repo, home_dir, current_branch="feat/work", origin_head="main")
        # A feature-branch repo nested two levels below the main-branch repo, so a
        # cwd resolved one level too deep lands on a non-default branch.
        nested_feat_repo = repo_dir / "sub" / "sub"
        init_local_repo(nested_feat_repo, home_dir, current_branch="feat/nested", origin_head="main")
        missing_dir = sandbox / "no-such-dir"

        write_t3_state(home_dir, "thr-marked.json", json.dumps({"fullSend": True, "role": None, "runId": None, "status": None}))
        t3_env = {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-marked"}

        blocked_commands = [
            ("gh_pr_create", "gh pr create --title 'Fix' --body 'Details'"),
            ("gh_pr_merge", "gh pr merge 42 --squash"),
            ("gh_api_post_pulls", "gh api -X POST repos/o/r/pulls -H 'Accept: application/vnd.github+json'"),
            ("gh_api_put_merge", "gh api --method PUT /repos/o/r/pulls/42/merge"),
            ("gh_api_implicit_f_pulls", "gh api repos/o/r/pulls -f title=hello -f head=feat -f base=main"),
            ("gh_api_attached_f_pulls", "gh api repos/o/r/pulls -ftitle=hello"),
            ("gh_api_attached_F_merge", "gh api repos/o/r/pulls/42/merge -Fmerge_method=squash"),
            ("gh_api_attached_XPOST", "gh api -XPOST repos/o/r/pulls"),
            ("gh_api_cluster_if_pulls", "gh api -if title=hello repos/o/r/pulls"),
            ("gh_api_raw_field_eq", "gh api repos/o/r/pulls --raw-field=title=hello"),
            ("gh_api_field_eq", "gh api repos/o/r/pulls --field=draft=true"),
            ("gh_api_implicit_F_merge", "gh api repos/o/r/pulls/42/merge -F merge_method=squash"),
            ("gh_api_implicit_input", "gh api repos/o/r/pulls --input body.json"),
            ("gh_api_implicit_input_eq", "gh api repos/o/r/merges --input=-"),
            ("git_push_bare_main", "git push"),
            ("git_push_explicit_main", "git push origin main"),
            ("git_push_head_to_main", "git push origin HEAD:main"),
            ("git_push_all", "git push --all"),
            ("git_push_mirror", "git push --mirror"),
            ("git_push_matching_colon", "git push origin :"),
            ("git_push_matching_force_colon", "git push origin +:"),
            ("git_C_feat_matching_colon", f"git -C {feat_repo} push origin :"),
            ("git_C_other_repo_default", f"git -C {other_repo} push"),
            ("git_C_fallback_master", f"git -C {fallback_repo} push"),
            ("git_C_quoted_pwd", 'git -C "$PWD" push'),
            ("git_C_braced_pwd", "git -C ${PWD} push"),
            ("cd_toplevel_subst_then_push", 'cd "$(git rev-parse --show-toplevel)" && git push'),
            ("git_C_unresolvable_subst_bare", 'git -C "$(pick_a_dir)" push'),
            ("git_C_unresolvable_subst_head", 'git -C "$(pick_a_dir)" push origin HEAD'),
            ("git_C_missing_dir_bare", f"git -C {missing_dir} push"),
            # Starting in the nested feature repo, a guarded cd back to the main
            # checkout moves later commands (and their substitutions) to main.
            ("guarded_cd_then_push", "cd sub/sub; cd ../.. || exit 1; git push"),
            ("guarded_cd_brace_fallback_then_push", "cd sub/sub; cd ../.. || { echo failed; exit 1; }; git push"),
            ("guarded_cd_then_substituted_push", "cd sub/sub; cd ../.. || exit 1; output=$(git push 2>&1)"),
            ("cd_then_substituted_push_from_feature", "cd sub/sub && cd ../.. && output=$(git push 2>&1)"),
            # Starting in the main checkout, a cd the shell may skip leaves it on main.
            ("skipped_if_cd_then_push", f"if [ -f {missing_dir}/flag ]; then cd sub/sub; fi; git push"),
            ("skipped_and_cd_then_push", f"test -f {missing_dir}/flag && cd sub/sub; git push"),
            ("skipped_case_cd_then_push", 'case "$MODE" in feature) cd sub/sub;; esac; git push'),
            ("skipped_loop_cd_then_push", f"while [ -f {missing_dir}/flag ]; do cd sub/sub; done; git push"),
            # Destinations computed by the shell: the current branch of the main
            # checkout resolves to main; anything unresolvable fails closed.
            ("push_show_current_subst", 'git push origin "$(git branch --show-current)"'),
            ("push_abbrev_ref_backticks", "git push -u origin `git rev-parse --abbrev-ref HEAD`"),
            ("push_head_to_symbolic_ref_subst", 'git push origin "HEAD:$(git symbolic-ref --short HEAD)"'),
            ("push_cd_main_then_show_current", 'cd sub/sub; cd ../.. && git push origin "$(git branch --show-current)"'),
            ("push_variable_destination", 'git push origin "$BRANCH"'),
            ("push_unknown_subst_destination", 'git push origin "$(pick_a_branch)"'),
            # Starting in the nested feature checkout, a checkout/switch to main
            # earlier in the same command makes the later push target main.
            ("checkout_main_then_bare_remote_push", "cd sub/sub && git checkout main && git merge --ff-only feat/nested && git push origin"),
            ("switch_main_then_push_show_current", 'cd sub/sub && git switch main && git push origin "$(git branch --show-current)"'),
            ("compound_with_blocked", "git status && gh pr create --fill"),
            ("command_after_heredoc", "cat <<'EOF'\nhello\nEOF\ngh pr create --fill"),
            ("unquoted_heredoc_subst", "cat <<EOF\n$(gh pr create --fill)\nEOF"),
        ]

        allowed_commands = [
            ("gh_pr_view", "gh pr view 42"),
            ("gh_api_get_pulls", "gh api repos/o/r/pulls"),
            ("gh_api_explicit_get_with_f", "gh api -X GET -f state=open repos/o/r/pulls"),
            ("gh_api_post_issues", "gh api repos/o/r/issues/1/comments -f body='check /pulls later'"),
            ("git_push_feature_branch", "git push origin feat/my-branch"),
            ("git_push_main_to_feature", "git push origin main:feat/my-branch"),
            ("git_C_feat_repo_bare", f"git -C {feat_repo} push"),
            ("git_C_other_repo_non_default_main", f"git -C {other_repo} push origin main"),
            ("git_C_quoted_pwd_feature", 'git -C "$PWD" push origin feat/my-branch'),
            ("git_C_unresolvable_subst_feature", 'git -C "$(pick_a_dir)" push origin feat/my-branch'),
            ("cd_nested_feature_repo_bare", "cd sub/sub && git push"),
            ("cd_feature_then_push_show_current", 'cd sub/sub && git push -u origin "$(git branch --show-current)"'),
            ("git_C_feat_repo_show_current", f'cd {feat_repo} && git push origin "HEAD:$(git rev-parse --abbrev-ref HEAD)"'),
            ("guarded_cd_feature_then_push", "cd sub/sub || exit 1; git push"),
            ("cd_feature_then_substituted_push", "cd sub/sub && output=$(git push 2>&1)"),
            ("guarded_cd_fallback_runs_in_prior_dir", "cd sub/sub; cd ../.. || git push; cd sub/sub; git push"),
            ("push_inside_conditional_cd_branch", "if [ -d sub/sub ]; then cd sub/sub; git push; fi"),
            ("cd_feature_on_every_branch_then_push", "if [ -f x ]; then cd sub/sub; else cd sub/sub; fi; git push"),
            # Starting on main, switching to a new branch first pushes only that branch.
            ("switch_create_then_push_head", "git switch -c feat/new && git push -u origin HEAD"),
            ("quoted_string_not_command", "echo 'gh pr create && git push origin main'"),
            ("quoted_heredoc_literal", "cat <<'EOF'\ngh pr create --fill\ngit push origin main\nEOF"),
            ("tab_stripped_heredoc_literal", "cat <<-'EOF'\n\tgh pr merge 1\n\tEOF"),
            (
                "heredoc_in_substitution_with_parens",
                "gh issue create --title Documentation --body \"$(cat <<'EOF'\n1) Update docs.\n2) Run tests.\nEOF\n)\"",
            ),
            ("other_command", "git status -sb"),
        ]

        for fx_name in HARNESS_FIXTURES:
            fx = load_fixture(fx_name)
            h_arg = fx["harness_arg"]
            for label, cmd in blocked_commands:
                with self.subTest(harness=fx_name, blocked=label):
                    payload = json.dumps(
                        substitute_obj(
                            fx["pre_tool_use_shell"],
                            {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$CMD": cmd},
                        )
                    )
                    proc = run_hook(h_arg, payload, home_dir, repo_dir, t3_env)
                    assert_protocol_block(self, h_arg, proc, require_redirect=True)

            for label, cmd in allowed_commands:
                with self.subTest(harness=fx_name, allowed=label):
                    payload = json.dumps(
                        substitute_obj(
                            fx["pre_tool_use_shell"],
                            {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$CMD": cmd},
                        )
                    )
                    proc = run_hook(h_arg, payload, home_dir, repo_dir, t3_env)
                    assert_protocol_allow(self, h_arg, proc)

            # Grok with an external tool runtime: top-level cwd is the already-resolved
            # step directory and toolInput.cwd keeps the original relative argument, so
            # the push runs in <repo>/sub (main-branch repo), not <repo>/sub/sub.
            if fx_name == "grok":
                with self.subTest(harness=fx_name, grok_relative_tool_cwd=True):
                    step = substitute_obj(
                        fx["pre_tool_use_shell"],
                        {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$CMD": "git push"},
                    )
                    step["cwd"] = str(repo_dir / "sub")
                    step["toolInput"]["cwd"] = "sub"
                    step["tool_input"]["cwd"] = "sub"
                    proc = run_hook(h_arg, json.dumps(step), home_dir, repo_dir, t3_env)
                    assert_protocol_block(self, h_arg, proc, require_redirect=True)

            # Non-shell tool is always allowed even in a marked thread
            with self.subTest(harness=fx_name, non_shell=True):
                non_shell = json.dumps(
                    substitute_obj(
                        fx["pre_tool_use_non_shell"],
                        {"$HOME": str(home_dir), "$REPO": str(repo_dir)},
                    )
                )
                proc = run_hook(h_arg, non_shell, home_dir, repo_dir, t3_env)
                assert_protocol_allow(self, h_arg, proc)

    def test_outside_t3_lifecycle_permissions_and_journal_clear(self) -> None:
        sandbox, home_dir, state_dir, repo_dir = make_sandbox(self)
        claude = load_fixture("claude")

        def prompt_call(prompt: str, session_id: str | None = None, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
            obj = substitute_obj(
                claude["user_prompt_submit"],
                {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$PROMPT": prompt},
            )
            if session_id is not None:
                obj["session_id"] = session_id
            return run_hook("claude", json.dumps(obj), home_dir, repo_dir, extra_env, state_dir=state_dir)

        def tool_call(cmd: str, session_id: str | None = None, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
            obj = substitute_obj(
                claude["pre_tool_use_shell"],
                {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$CMD": cmd},
            )
            if session_id is not None:
                obj["session_id"] = session_id
            return run_hook("claude", json.dumps(obj), home_dir, repo_dir, extra_env, state_dir=state_dir)

        # Embedded phrase must NOT mark
        assert_protocol_allow(self, "claude", prompt_call("Please explain how full send works."))
        self.assertFalse((state_dir / "hook-sessions").exists())

        # FULLSEND_RUN_ID skips marking and blocking completely
        assert_protocol_allow(self, "claude", prompt_call("Full send.", extra_env={"FULLSEND_RUN_ID": "fs-active"}))
        self.assertFalse((state_dir / "hook-sessions").exists())

        # Standalone trigger with path-traversal session id writes filename-safe 0600 mark inside 0700 dir
        evil_sid = "../../escape/sess"
        assert_protocol_allow(self, "claude", prompt_call("Fix the bug.\nFULL SEND!", session_id=evil_sid))
        hs_dir = state_dir / "hook-sessions"
        self.assertEqual(stat.S_IMODE(hs_dir.stat().st_mode), 0o700)
        mark_files = list(hs_dir.glob("*.json"))
        self.assertEqual(len(mark_files), 1)
        mark_file = mark_files[0]
        self.assertEqual(mark_file.parent.resolve(), hs_dir.resolve())
        self.assertEqual(stat.S_IMODE(mark_file.stat().st_mode), 0o600)
        mark_data = json.loads(mark_file.read_text(encoding="utf-8"))
        self.assertEqual(mark_data["sessionId"], evil_sid)
        marked_at = mark_data["markedAt"]
        parsed_marked_at = datetime.datetime.strptime(marked_at, "%Y-%m-%dT%H:%M:%S.%fZ").replace(
            tzinfo=datetime.timezone.utc
        )
        self.assertEqual(
            parsed_marked_at.strftime("%Y-%m-%dT%H:%M:%S.") + f"{parsed_marked_at.microsecond // 1000:03d}Z",
            marked_at,
        )

        # Marked session blocks gh pr create, unless FULLSEND_RUN_ID is set
        assert_protocol_block(self, "claude", tool_call("gh pr create --fill", session_id=evil_sid), require_redirect=True)
        assert_protocol_allow(self, "claude", tool_call("gh pr create --fill", session_id=evil_sid, extra_env={"FULLSEND_RUN_ID": "fs-active"}))

        # Cancel wins over full send in the same prompt and deletes the mark
        assert_protocol_allow(self, "claude", prompt_call("Full send.\nCancel full send.", session_id=evil_sid))
        self.assertEqual(list(hs_dir.glob("*.json")), [])
        assert_protocol_allow(self, "claude", tool_call("gh pr create --fill", session_id=evil_sid))

        # Re-mark and verify non-qualifying journals leave mark in place
        assert_protocol_allow(self, "claude", prompt_call("Full send."))
        runs_dir = state_dir / "runs"

        def write_journal(run_id: str, lines: list[str]) -> None:
            rdir = runs_dir / run_id
            rdir.mkdir(parents=True, exist_ok=True)
            (rdir / "journal.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

        # 1. Stopped run (not completed)
        write_journal("run-stopped", [
            json.dumps({"seq": 1, "ts": "2099-01-01T00:00:00.000Z", "type": "run_created", "payload": {}}),
            json.dumps({"seq": 2, "ts": "2099-01-01T00:01:00.000Z", "type": "run_stopped", "payload": {}}),
        ])
        # 2. Split child run (has splitParent)
        write_journal("run-split", [
            json.dumps({"seq": 1, "ts": "2099-01-01T00:00:00.000Z", "type": "run_created", "payload": {"splitParent": {"runId": "p1", "partId": "P1"}}}),
            json.dumps({"seq": 2, "ts": "2099-01-01T00:01:00.000Z", "type": "run_completed", "payload": {}}),
        ])
        # 3. T3-origin run (has originThreadId)
        write_journal("run-t3", [
            json.dumps({"seq": 1, "ts": "2099-01-01T00:00:00.000Z", "type": "run_created", "payload": {"originThreadId": "thr-1"}}),
            json.dumps({"seq": 2, "ts": "2099-01-01T00:01:00.000Z", "type": "run_completed", "payload": {}}),
        ])
        # 4. Run created BEFORE markedAt
        write_journal("run-old", [
            json.dumps({"seq": 1, "ts": "2000-01-01T00:00:00.000Z", "type": "run_created", "payload": {}}),
            json.dumps({"seq": 2, "ts": "2099-01-01T00:01:00.000Z", "type": "run_completed", "payload": {}}),
        ])
        # 5. Scan errors (corrupt JSON line, damaged completed journal, and unreadable journal)
        # leave the mark intact; a damaged journal is rejected as completion evidence.
        write_journal("run-corrupt", ["{not json"])
        write_journal("run-damaged-complete", [
            json.dumps({"seq": 1, "ts": "2099-01-01T00:00:00.000Z", "type": "run_created", "payload": {}}),
            "{not json",
            json.dumps({"seq": 3, "ts": "2099-01-01T00:01:00.000Z", "type": "run_completed", "payload": {}}),
        ])
        write_journal("run-unreadable", [
            json.dumps({"seq": 1, "ts": "2099-01-01T00:00:00.000Z", "type": "run_created", "payload": {}}),
            json.dumps({"seq": 2, "ts": "2099-01-01T00:01:00.000Z", "type": "run_completed", "payload": {}}),
        ])
        unreadable_journal = runs_dir / "run-unreadable" / "journal.jsonl"
        os.chmod(unreadable_journal, 0o000)
        mark_before = {
            p.name: p.read_text(encoding="utf-8")
            for p in sorted(hs_dir.glob("*.json"))
        }
        assert_protocol_block(self, "claude", tool_call("gh pr create --fill"), require_redirect=True)
        mark_after = {
            p.name: p.read_text(encoding="utf-8")
            for p in sorted(hs_dir.glob("*.json"))
        }
        self.assertEqual(mark_after, mark_before)

        # Clean up scan-error runs, then add a qualifying completed run: clears the mark and allows
        os.chmod(unreadable_journal, 0o600)
        shutil.rmtree(runs_dir / "run-unreadable")
        shutil.rmtree(runs_dir / "run-damaged-complete")
        shutil.rmtree(runs_dir / "run-corrupt")
        write_journal("run-done", [
            json.dumps({"seq": 1, "ts": "2099-01-01T00:00:00.000Z", "type": "run_created", "payload": {}}),
            json.dumps({"seq": 2, "ts": "2099-01-01T00:02:00.000Z", "type": "run_completed", "payload": {}}),
        ])
        assert_protocol_allow(self, "claude", tool_call("gh pr create --fill"))
        self.assertEqual(list(hs_dir.glob("*.json")), [])

        # Corrupt/unreadable mark file outside T3 blocks
        shutil.rmtree(runs_dir)
        assert_protocol_allow(self, "claude", prompt_call("Full send."))
        mf = list(hs_dir.glob("*.json"))[0]
        mf.write_text("{corrupt", encoding="utf-8")
        assert_protocol_block(self, "claude", tool_call("git status"))
        os.chmod(mf, 0o000)
        assert_protocol_block(self, "claude", tool_call("git status"))

    def test_error_fail_closed_rule_antigravity_and_minimal_path(self) -> None:
        sandbox, home_dir, _state_dir, repo_dir = make_sandbox(self)
        claude = load_fixture("claude")
        agy = load_fixture("antigravity")

        write_t3_state(home_dir, "thr-marked.json", json.dumps({"fullSend": True, "role": None, "runId": None, "status": None}))
        write_t3_state(home_dir, "thr-unmarked.json", json.dumps({"fullSend": False, "role": None, "runId": None, "status": None}))
        write_t3_state(home_dir, "thr-empty-role.json", json.dumps({"fullSend": False, "role": "", "runId": None, "status": None}))
        write_t3_state(home_dir, "thr-bad-runid.json", json.dumps({"fullSend": False, "role": None, "runId": 42, "status": None}))

        # Unmarked thread ALWAYS allows on malformed JSON, unparseable shell command, or missing python3
        unmarked_env = {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-unmarked"}
        for h_arg in ("claude", "codex", "antigravity"):
            with self.subTest(unmarked_bad_json=h_arg):
                assert_protocol_allow(self, h_arg, run_hook(h_arg, "{bad json", home_dir, repo_dir, unmarked_env))
            with self.subTest(unmarked_missing_python=h_arg):
                assert_protocol_allow(self, h_arg, run_hook(h_arg, "{}", home_dir, repo_dir, unmarked_env, path_override=""))
        # Missing python3 preserves T3 contract validation: empty-string role is unmarked (allow), numeric runId is off-contract (deny)
        assert_protocol_allow(
            self,
            "antigravity",
            run_hook("antigravity", "{}", home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-empty-role"}, path_override=""),
        )
        assert_protocol_block(
            self,
            "antigravity",
            run_hook("antigravity", "{}", home_dir, repo_dir, {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-bad-runid"}, path_override=""),
        )

        # Unset thread id + malformed JSON makes session-id lookup count as missing -> unmarked -> allow
        assert_protocol_allow(self, "antigravity", run_hook("antigravity", "{bad json", home_dir, repo_dir, {"T3CODE_MANAGED": "1"}))

        # Missing python3: a truncated payload has no session id, so a marked by-session target is not consulted
        by_sess = home_dir / ".t3" / "fullsend" / "by-session" / f"{claude['session_id']}.json"
        by_sess.parent.mkdir(parents=True, exist_ok=True)
        os.symlink("../thr-marked.json", by_sess)
        full_payload = json.dumps(
            substitute_obj(
                claude["pre_tool_use_shell"],
                {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$CMD": "gh pr create --fill"},
            )
        )
        for h_arg in ("claude", "antigravity"):
            with self.subTest(missing_python_by_session_valid=h_arg):
                assert_protocol_block(self, h_arg, run_hook(h_arg, full_payload, home_dir, repo_dir, {"T3CODE_MANAGED": "1"}, path_override=""))
            with self.subTest(missing_python_by_session_truncated=h_arg):
                assert_protocol_allow(self, h_arg, run_hook(h_arg, full_payload[:-1], home_dir, repo_dir, {"T3CODE_MANAGED": "1"}, path_override=""))

        # Missing python3 outside T3: only the current session's own mark file decides
        outside_state = sandbox / "outside-state"
        prompt_payload = json.dumps(
            substitute_obj(claude["user_prompt_submit"], {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$PROMPT": "Full send."})
        )
        other_prompt = json.loads(prompt_payload)
        other_prompt["session_id"] = "other-session"
        for payload in (prompt_payload, json.dumps(other_prompt)):
            assert_protocol_allow(self, "claude", run_hook("claude", payload, home_dir, repo_dir, state_dir=outside_state))
        marks = {
            json.loads(p.read_text(encoding="utf-8"))["sessionId"]: p
            for p in (outside_state / "hook-sessions").glob("*.json")
        }
        self.assertEqual(sorted(marks), sorted([claude["session_id"], "other-session"]))
        marks[claude["session_id"]].write_text("{broken json", encoding="utf-8")
        os.chmod(marks["other-session"], 0o000)
        current_call = full_payload
        unmarked_call = json.loads(full_payload)
        unmarked_call["session_id"] = "unmarked-session"
        assert_protocol_block(self, "antigravity", run_hook("antigravity", current_call, home_dir, repo_dir, state_dir=outside_state, path_override=""))
        assert_protocol_allow(self, "antigravity", run_hook("antigravity", json.dumps(unmarked_call), home_dir, repo_dir, state_dir=outside_state, path_override=""))

        # Marked thread FAILS CLOSED on malformed JSON, unparseable command syntax, and missing python3
        marked_env = {"T3CODE_MANAGED": "1", "T3CODE_THREAD_ID": "thr-marked"}
        for h_arg, fx in (("claude", claude), ("antigravity", agy)):
            with self.subTest(marked_bad_json=h_arg):
                assert_protocol_block(self, h_arg, run_hook(h_arg, "{bad json", home_dir, repo_dir, marked_env))
            with self.subTest(marked_bad_shell_syntax=h_arg):
                bad_cmd_payload = json.dumps(
                    substitute_obj(
                        fx["pre_tool_use_shell"],
                        {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$CMD": 'git commit -m "unterminated'},
                    )
                )
                assert_protocol_block(self, h_arg, run_hook(h_arg, bad_cmd_payload, home_dir, repo_dir, marked_env))
            with self.subTest(marked_missing_python=h_arg):
                assert_protocol_block(self, h_arg, run_hook(h_arg, "{}", home_dir, repo_dir, marked_env, path_override=""))

        # Minimal PATH=/usr/bin:/bin works for all harnesses
        for fx_name in HARNESS_FIXTURES:
            fx = load_fixture(fx_name)
            h_arg = fx["harness_arg"]
            payload = json.dumps(
                substitute_obj(
                    fx["pre_tool_use_shell"],
                    {"$HOME": str(home_dir), "$REPO": str(repo_dir), "$CMD": "git push"},
                )
            )
            with self.subTest(minimal_path=fx_name):
                proc = run_hook(h_arg, payload, home_dir, repo_dir, marked_env, path_override="/usr/bin:/bin")
                assert_protocol_block(self, h_arg, proc, require_redirect=True)


if __name__ == "__main__":
    unittest.main()
