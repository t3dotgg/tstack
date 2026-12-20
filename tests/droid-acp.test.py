"""Exercise the same stdio bridge that T3 launches, without a Factory account."""

import json
import os
from pathlib import Path
import select
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
BRIDGE = ROOT / "scripts/droid-acp"


def request(method, **params):
    return {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}


def catalog(session, *names):
    return request("session/update", sessionId=session, update={
        "sessionUpdate": "available_commands_update",
        "availableCommands": [{"name": n, "description": n} for n in names],
    })


def prompt(session, *texts):
    return request("session/prompt", sessionId=session,
                   prompt=[{"type": "text", "text": t} for t in texts])


# ACP mode echoes each request so tests can emit catalog notifications on
# demand. Stream mode imitates Droid's JSON-RPC API for in-place actions.
FAKE_DROID = """#!/usr/bin/env python3
import json, os, sys, time
if sys.argv[1:] == ["exec", "--output-format", "acp-daemon"]:
    for line in sys.stdin:
        print(line, end="", flush=True)
    sys.exit()
assert sys.argv[1:] == ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"]
results = {
    "droid.get_context_breakdown": {"usedTokens": 5000, "contextBudget": 20000, "categories": [
        {"name": "Messages", "tokens": 4000}, {"name": "Skills", "tokens": 1000}, {"name": "Empty", "tokens": 0}]},
    "droid.list_mcp_servers": {"servers": [{"name": "exa", "displayName": "Exa", "status": "connected"}]},
    "droid.list_skills": {"skills": [{"name": "one", "location": "personal"},
                                     {"name": "off", "location": "project", "enabled": False}]},
}
for line in sys.stdin:
    request = json.loads(line)
    method, params = request["method"], request["params"]
    with open(os.path.join(os.environ["HOME"], "stream.log"), "a") as log:
        log.write(json.dumps([method, params, os.getcwd()]) + "\\n")
    reply = {"jsonrpc": "2.0", "type": "response", "id": request["id"]}
    if method == "droid.load_session" and params["sessionId"] == "missing":
        reply["error"] = {"code": -32004, "message": "Session not found"}
    elif method == "droid.load_session":
        reply["result"] = {"workingState": "streaming" if params["sessionId"] == "busy" else "idle"}
    elif method == "droid.compact_session":
        if params.get("customInstructions") == "slow":
            time.sleep(30)
        reply["result"] = {"newSessionId": "a", "removedCount": 3}
    else:
        reply["result"] = results[method]
    print(json.dumps({"type": "notification", "method": "droid.session_notification"}), flush=True)
    print(json.dumps(reply), flush=True)
"""


class BridgeTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        project = self.project = Path(home.name) / "project"
        project.mkdir()
        self.personal = Path(home.name) / ".factory/skills"
        self.install_skills(self.personal, ["one", "native"])
        self.install_skills(project / ".factory/skills", ["two"])
        droid = Path(home.name) / "droid"
        # Echo each request so the test can emit catalog notifications on demand.
        droid.write_text(FAKE_DROID)
        droid.chmod(0o755)
        self.proc = subprocess.Popen(
            [BRIDGE, "exec", "--output-format", "acp-daemon"],
            env=dict(os.environ, HOME=home.name, PATH=home.name + os.pathsep + os.environ["PATH"]),
            cwd=project, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
        )
        self.addCleanup(self.close)

    def install_skills(self, root, names):
        for name in names:
            skill = root / name / "SKILL.md"
            skill.parent.mkdir(parents=True)
            skill.touch()

    def close(self):
        self.proc.stdin.close()
        try:
            self.assertEqual(self.proc.wait(timeout=5), 0)
        finally:
            self.proc.kill()
            self.proc.wait()
            self.proc.stdout.close()

    def write(self, message):
        self.proc.stdin.write(json.dumps(message).encode() + b"\n")

    def receive(self, timeout=2):
        self.assertTrue(select.select([self.proc.stdout], [], [], timeout)[0], "no ACP reply")
        return json.loads(self.proc.stdout.readline())

    def send(self, message):
        self.write(message)
        return self.receive()

    def test_discovery(self):
        skills = sorted(p.parent.name for p in (ROOT / "skills").glob("*/SKILL.md"))
        self.install_skills(self.personal, skills)
        message = catalog("a", *skills, "native", "$native", "other:command", "init", "review")
        original = message["params"]["update"]["availableCommands"]
        items = self.send(message)["params"]["update"]["availableCommands"]
        self.assertEqual(items[:len(original)], original)
        self.assertEqual([item for item in items[len(original):] if item["name"].startswith("$")],
                         [{"name": "$" + n, "description": n} for n in skills])
        self.assertEqual(self.send(prompt("a", "$native")), prompt("a", "$native"))
        literal = prompt("a", "echo $review\n$init = 1\nMention $review in this log")
        self.assertEqual(self.send(literal), literal)

    def commands(self, session, *names):
        items = self.send(catalog(session, *names))["params"]["update"]["availableCommands"]
        result = {item["name"].lower(): item for item in items}
        self.assertEqual(len(result), len(items))
        return result

    def test_action_catalog_and_native_precedence(self):
        items = self.commands("a")
        self.assertEqual(sorted(items), ["compact", "compress", "context", "mcp", "skills"])
        self.assertTrue(all(item["description"].startswith("Droid: ") for item in items.values()))
        items = self.commands("b", "compact", "Compress", "other")
        self.assertEqual(items["compact"]["description"], "compact")
        self.assertEqual(items["compress"], {"name": "Compress", "description": "Compress"})
        self.assertEqual(sorted(items), ["compact", "compress", "context", "mcp", "other", "skills"])
        for text in ("/compact", "/compress keep notes"):
            self.assertEqual(self.send(prompt("b", text)), prompt("b", text))
        self.write(prompt("b", "/context"))
        self.assertIn("Context:", self.chat("b"))
        self.assertEqual(self.receive(timeout=5)["result"], {"stopReason": "end_turn"})

    def chat(self, session):
        update = self.receive()["params"]
        self.assertEqual(update["sessionId"], session)
        return update["update"]["content"]["text"]

    def stream_log(self):
        log = self.project.parent / "stream.log"
        lines = [json.loads(line) for line in log.read_text().splitlines()]
        log.unlink()
        return lines

    def test_compress_runs_in_place(self):
        self.write(prompt("a", "/compress"))
        self.assertIn("Compressing", self.chat("a"))
        self.assertIn("3 messages", self.chat("a"))
        self.assertEqual(self.receive(timeout=5), {"jsonrpc": "2.0", "id": 1, "result": {"stopReason": "end_turn"}})
        self.assertEqual(self.stream_log(), [["droid.load_session", {"sessionId": "a"}, str(self.project.resolve())],
                                             ["droid.compact_session", {}, str(self.project.resolve())]])
        wrapped = prompt("a", "<t3_code_instructions>rules</t3_code_instructions>\n"
                         "<user_request>\n/compact keep the plan\n</user_request>",
                         "<runtime_info>ignore</runtime_info>")
        self.write(wrapped)
        self.chat("a")
        self.chat("a")
        self.assertEqual(self.receive(timeout=5)["result"], {"stopReason": "end_turn"})
        self.assertEqual(self.stream_log()[1][1], {"customInstructions": "keep the plan"})
        self.assertEqual(self.send(prompt("a", "next")), prompt("a", "next"))

    def test_read_only_actions(self):
        expected = {
            "/context": "Context: 5,000 of 20,000 tokens (25%)\n- Messages: 4,000\n- Skills: 1,000",
            " /mcp ": "MCP servers:\n- Exa: connected",
            "/skills": "Skills:\n- one (personal)",
        }
        for text, reply in expected.items():
            self.write(prompt("a", text))
            self.assertEqual(self.chat("a"), reply)
            self.assertEqual(self.receive(timeout=5)["result"], {"stopReason": "end_turn"})

    def test_action_errors(self):
        for session, reason in (("missing", "Session not found"), ("busy", "current Droid turn")):
            self.write(prompt(session, "/context"))
            error = self.receive(timeout=5)["error"]["message"]
            self.assertIn("/context failed", error)
            self.assertIn(reason, error)

    def test_cancel_stops_action(self):
        self.write(prompt("a", "/compress slow"))
        self.chat("a")
        self.assertIn("still running /compress", self.send(prompt("a", "hello"))["error"]["message"])
        cancel = {"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": "a"}}
        self.write(cancel)
        self.assertEqual(self.receive(), {"jsonrpc": "2.0", "id": 1, "result": {"stopReason": "cancelled"}})
        self.assertEqual(self.receive(), cancel)
        self.assertEqual(self.send(prompt("a", "next")), prompt("a", "next"))
        self.assertFalse(select.select([self.proc.stdout], [], [], 1)[0])

    def test_other_slash_text_reaches_droid(self):
        for text in ("/context extra", "/skills one", "why /compact", "`/compress`", "/compactly",
                     "/path/to/file", "/unknown", "/review args"):
            self.assertEqual(self.send(prompt("a", text)), prompt("a", text))
        self.assertEqual(self.send(prompt("a", "/compress", "/context")), prompt("a", "/compress", "/context"))
        attached = prompt("a", "/compact")
        attached["params"]["prompt"].append({"type": "image", "mimeType": "image/png", "data": "AA=="})
        self.assertEqual(self.send(attached), attached)

    def test_custom_commands(self):
        personal = self.personal.parent / "commands"
        personal.mkdir()
        (personal / "Personal.md").touch()
        (personal / "Code Review.md").touch()
        root = self.project / ".factory/commands/nested"
        root.mkdir(parents=True)
        (root / "Code Review.MD").touch()
        (root / "A_b--C.py").write_text("#!/usr/bin/env python3\nraise SystemExit(1)\n")
        (root / "ignore.txt").write_text("not a command")
        (root / "other.md").touch()
        (root / "compact.md").touch()
        (root / "context.md").touch()
        (root / "link.md").symlink_to(root / "ignore.txt")
        os.mkfifo(root / "pipe")
        items = self.commands("a", "other")
        self.assertIn("Personal", items["personal"]["description"])
        self.assertIn("Project", items["code-review"]["description"])
        self.assertIn("a_b-c", items)
        self.assertEqual(items["other"]["description"], "other")
        self.assertIn("Droid: ", items["compact"]["description"])
        self.assertIn("Droid: ", items["context"]["description"])
        self.assertTrue({"ignore", "pipe", "link", "$code-review"}.isdisjoint(items))
        self.assertEqual(self.send(prompt("a", "/code-review args")), prompt("a", "/code-review args"))
        (root / "Code Review.MD").unlink()
        self.assertIn("Personal", self.commands("a")["code-review"]["description"])

    def test_commands_use_session_directory(self):
        repo = self.project.parent / "another"
        (repo / ".git").mkdir(parents=True)
        (repo / ".factory/commands").mkdir(parents=True)
        (repo / ".factory/commands/local.md").touch()
        sub = repo / "sub"
        sub.mkdir()
        self.send(request("session/new", cwd=str(sub), mcpServers=[]))
        self.send({"jsonrpc": "2.0", "id": 1, "result": {"sessionId": "a"}})
        self.assertIn("local", self.commands("a"))
        self.assertNotIn("local", self.commands("b"))
        self.send(request("session/close", sessionId="a"))
        self.assertNotIn("local", self.commands("a"))
        self.send(request("session/resume", sessionId="a", cwd=str(sub), mcpServers=[]))
        self.assertIn("local", self.commands("a"))

    def test_catalog_before_session_reply(self):
        other = self.project.parent / "other"
        self.install_skills(other / ".factory/skills", ["three"])
        self.send(request("session/new", cwd=str(other), mcpServers=[]))
        fork = request("session/fork", sessionId="parent", cwd=str(self.project), mcpServers=[])
        fork["id"] = 2
        self.send(fork)
        self.write(catalog("a", "two", "three"))
        self.write(catalog("b", "two", "three"))
        reply = {"jsonrpc": "2.0", "id": 1, "result": {"sessionId": "a"}}
        self.assertEqual(self.send(reply), reply)
        items = self.receive()["params"]["update"]["availableCommands"]
        self.assertEqual([c["name"] for c in items if c["name"].startswith("$")], ["$three"])
        self.send({"jsonrpc": "2.0", "id": 2, "result": {"sessionId": "b"}})
        items = self.receive()["params"]["update"]["availableCommands"]
        self.assertEqual([c["name"] for c in items if c["name"].startswith("$")], ["$two"])

    def test_scoped_updates(self):
        self.send(catalog("a", "one"))
        self.send(catalog("b", "two"))
        self.assertEqual(self.send(prompt("a", "$one $two")), prompt("a", "/one $two"))
        self.assertEqual(self.send(prompt("b", "$one $two")), prompt("b", "$one /two"))
        self.send(catalog("a", "two"))
        self.assertEqual(self.send(prompt("a", "$one $two")), prompt("a", "$one /two"))
        self.send(catalog("b"))
        self.assertEqual(self.send(prompt("b", "$two")), prompt("b", "$two"))
        for method in ("session/close", "session/load", "session/resume"):
            self.send(request(method, sessionId="a"))
            self.write(prompt("a", "$two"))
            self.send_catalog_after_prompt("a", "one")
            self.assertEqual(self.receive(), prompt("a", "$two"))
            self.send(catalog("a", "two"))

    def send_catalog_after_prompt(self, session, name):
        result = self.send(catalog(session, name))
        self.assertEqual(result["params"]["update"]["sessionUpdate"], "available_commands_update")

    def test_slow_catalog_does_not_block_other_traffic(self):
        self.write(prompt("a", "$one"))
        reply = {"jsonrpc": "2.0", "id": 42, "result": {}}
        self.assertEqual(self.send(reply), reply)
        self.send(catalog("b", "two"))
        self.assertEqual(self.send(prompt("b", "$two")), prompt("b", "/two"))
        self.send_catalog_after_prompt("a", "one")
        self.assertEqual(self.receive(), prompt("a", "/one"))

    def test_cancel_before_discovery(self):
        self.write(prompt("a", "$one"))
        cancel = {"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": "a"}}
        self.write(cancel)
        self.assertEqual(self.receive(), {"jsonrpc": "2.0", "id": 1, "result": {"stopReason": "cancelled"}})
        self.assertEqual(self.receive(), cancel)
        self.send_catalog_after_prompt("a", "one")
        self.assertEqual(self.send(prompt("a", "next")), prompt("a", "next"))

    def test_timeout_is_explicit_and_never_replays(self):
        self.write(prompt("a", "$one"))
        result = self.receive(timeout=7)
        self.assertEqual(result["id"], 1)
        self.assertIn("timed out", result["error"]["message"])
        self.send_catalog_after_prompt("a", "one")
        self.assertEqual(self.send(prompt("a", "next")), prompt("a", "next"))

    def test_literal_mentions_and_encoding(self):
        self.send(catalog("a", "one", "two"))
        literals = [
            "`` $one ` $two ``", "````markdown\n```sh\n$one\n```\n$two\n````",
            "~~~~\n$one\n~~~\n$two\n~~~~", "    $one", "\t$two",
            "echo $one", "$one = 1", "printf '%s' $two", "export value=$one",
            "read -r $one", "unset $two", "1. first\n    $one the rest", "- item\n\t- $two",
            "echo hello $one", "printf hi $two", "`start $one\necho $two\nend`",
            "`code`$one", "$one`code`", "`` $one\n$two ``",
        ]
        for literal in literals:
            with self.subTest(literal=literal):
                self.assertEqual(self.send(prompt("a", literal + "\nUse $one")),
                                 prompt("a", literal + "\nUse /one"))
        self.assertEqual(self.send(prompt("a", "\ud83d $two")), prompt("a", "\ud83d /two"))
        self.assertEqual(self.send(prompt("a", "$one")), prompt("a", "/one"))

    def test_prose_boundaries(self):
        self.send(catalog("a", "one"))
        for text in (
            "read src/a.py and then $one it", "export the report, then $one",
            "local changes need $one", "The ` char is odd.\n\n$one this `foo` please",
            "`snippet` $one `more`",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.send(prompt("a", text)), prompt("a", text.replace("$one", "/one")))

    def test_user_text_only(self):
        self.send(catalog("a", "one", "two"))
        repeated = "<t3_code_instructions>$one</t3_code_instructions><user_request>$one</user_request>"
        self.assertEqual(self.send(prompt("a", repeated)),
                         prompt("a", repeated.replace("<user_request>$one", "<user_request>/one")))
        envelope = ("<t3_code_instructions>\nkeep $one unchanged\n</t3_code_instructions>\n\n"
                    "<user_request>\nUse $one, then $two.\n</user_request>")
        message = prompt("a", "<external_note>keep $two here</external_note>", envelope,
                         "<runtime_info>ignore $one too</runtime_info>")
        message["params"]["prompt"].append({"type": "resource_link", "uri": "file:///$one"})
        result = self.send(message)
        message["params"]["prompt"][1]["text"] = envelope.replace(
            "Use $one, then $two.", "Use /one , then /two .")
        self.assertEqual(result, message)
        for token in ("$one", "/one", "/skill:one"):
            self.assertEqual(self.send(prompt("a", token + " details")), prompt("a", "/one details"))

    def test_passthrough(self):
        self.send(catalog("a", "one"))
        for message in (
            prompt("a", r"$HOME $unknown $one-more $one/file ${one} \$one `$one` x$one $12"),
            prompt("a", "```sh\necho $one\n```"),
            request("session/cancel", sessionId="a"),
            request("session/update", sessionId="a", update={
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "$one"},
            }),
            {"jsonrpc": "2.0", "id": 123, "result": {"text": "$one"}},
        ):
            self.assertEqual(self.send(message), message)


if __name__ == "__main__":
    unittest.main()
