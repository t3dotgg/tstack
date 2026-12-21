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


class BridgeTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        project = self.project = Path(home.name) / "project"
        project.mkdir()
        self.personal = Path(home.name) / ".factory/commands"
        droid = Path(home.name) / "droid"
        # Echo each request so the test can emit catalog notifications on demand.
        droid.write_text("""#!/usr/bin/env python3
import sys
assert sys.argv[1:] == ["exec", "--output-format", "acp-daemon"]
for line in sys.stdin:
    print(line, end="", flush=True)
""")
        droid.chmod(0o755)
        self.proc = subprocess.Popen(
            [BRIDGE, "exec", "--output-format", "acp-daemon"],
            env=dict(os.environ, HOME=home.name, PATH=home.name + os.pathsep + os.environ["PATH"]),
            cwd=project, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
        )
        self.addCleanup(self.close)

    def add_command(self, root, name):
        root.mkdir(parents=True, exist_ok=True)
        (root / name).touch()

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

    def receive_line(self, timeout=2):
        self.assertTrue(select.select([self.proc.stdout], [], [], timeout)[0], "no ACP reply")
        return self.proc.stdout.readline()

    def receive(self):
        return json.loads(self.receive_line())

    def send(self, message):
        self.write(message)
        return self.receive()

    def commands(self, session, *names):
        items = self.send(catalog(session, *names))["params"]["update"]["availableCommands"]
        return {item["name"]: item for item in items}

    def test_native_catalog_is_kept(self):
        message = catalog("a", "council", "Review", "review", "other:command")
        items = self.send(message)["params"]["update"]["availableCommands"]
        native = message["params"]["update"]["availableCommands"]
        self.assertEqual(items[:-1], native)
        self.assertEqual(items[-1]["name"], "compress")
        self.assertIn("CLI", items[-1]["description"])
        message = catalog("b", "Compress")
        self.assertEqual(self.send(message), message)

    def test_custom_commands(self):
        personal = self.personal
        self.add_command(personal, "Personal.md")
        self.add_command(personal, "Code Review.md")
        root = self.project / ".factory/commands/nested"
        self.add_command(root, "Code Review.MD")
        (root / "A_b--C.py").write_text("#!/usr/bin/env python3\nraise SystemExit(1)\n")
        (root / "ignore.txt").write_text("not a command")
        self.add_command(root, "other.md")
        self.add_command(root, "compact.md")
        self.add_command(root, "context.md")
        (root / "link.md").symlink_to(root / "ignore.txt")
        os.mkfifo(root / "pipe")
        items = self.commands("a", "Other")
        self.assertEqual(list(items), ["Other", "a_b-c", "code-review", "context", "personal", "compress"])
        self.assertIn("Personal", items["personal"]["description"])
        self.assertIn("Project", items["code-review"]["description"])
        self.assertEqual(items["Other"]["description"], "Other")
        (root / "Code Review.MD").unlink()
        self.assertIn("Personal", self.commands("a")["code-review"]["description"])
        self.assertEqual(list(self.commands("b", "compact")),
                         ["compact", "a_b-c", "code-review", "context", "other", "personal", "compress"])

    def test_commands_use_session_directory(self):
        repo = self.project.parent / "another"
        (repo / ".git").mkdir(parents=True)
        self.add_command(repo / ".factory/commands", "local.md")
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
        self.add_command(other / ".factory/commands", "three.md")
        self.add_command(self.project / ".factory/commands", "two.md")
        self.send(request("session/new", cwd=str(other), mcpServers=[]))
        fork = request("session/fork", sessionId="parent", cwd=str(self.project), mcpServers=[])
        fork["id"] = 2
        self.send(fork)
        self.write(catalog("a"))
        self.write(catalog("b"))
        reply = {"jsonrpc": "2.0", "id": 1, "result": {"sessionId": "a"}}
        self.assertEqual(self.send(reply), reply)
        items = self.receive()["params"]["update"]["availableCommands"]
        self.assertEqual([c["name"] for c in items], ["three", "compress"])
        self.send({"jsonrpc": "2.0", "id": 2, "result": {"sessionId": "b"}})
        items = self.receive()["params"]["update"]["availableCommands"]
        self.assertEqual([c["name"] for c in items], ["two", "compress"])

    def test_failed_open_releases_held_catalog(self):
        self.send(request("session/new", cwd=str(self.project), mcpServers=[]))
        self.write(catalog("a", "one"))
        error = {"jsonrpc": "2.0", "id": 1, "error": {"code": -32000, "message": "no"}}
        self.assertEqual(self.send(error), error)
        names = [c["name"] for c in self.receive()["params"]["update"]["availableCommands"]]
        self.assertEqual(names, ["one", "compress"])

    def test_everything_else_passes_through_unchanged(self):
        self.add_command(self.personal, "one.md")
        self.commands("a", "council")
        wrapped = ("<t3_code_instructions>rules</t3_code_instructions>\n"
                   "<user_request>\nUse $council, then /one.\n</user_request>")
        for message in (
            prompt("a", "$council"), prompt("a", "/skill:council details"), prompt("a", "/one args"),
            prompt("a", "/compress keep the plan"), prompt("a", wrapped, "\ud83d $one"),
            prompt("unknown", "$council"),
            request("session/cancel", sessionId="a"),
            request("session/update", sessionId="a", update={
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "$one"},
            }),
            {"jsonrpc": "2.0", "id": 123, "result": {"text": "available_commands_update"}},
            [1, 2],
        ):
            with self.subTest(message=message):
                # Byte equality: the bridge must not even re-encode these.
                line = json.dumps(message).encode() + b"\n"
                self.proc.stdin.write(line)
                self.assertEqual(self.receive_line(), line)
        self.proc.stdin.write(b"not json available_commands_update\n")
        self.assertEqual(self.receive_line(), b"not json available_commands_update\n")


if __name__ == "__main__":
    unittest.main()
