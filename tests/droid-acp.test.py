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
        project = Path(home.name) / "project"
        project.mkdir()
        self.personal = Path(home.name) / ".factory/skills"
        self.install_skills(self.personal, ["one", "native"])
        self.install_skills(project / ".factory/skills", ["two"])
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
        self.assertEqual(items[len(original):],
                         [{"name": "$" + n, "description": n} for n in skills])
        self.assertEqual(self.send(prompt("a", "$native")), prompt("a", "$native"))
        literal = prompt("a", "echo $review\n$init = 1\nMention $review in this log")
        self.assertEqual(self.send(literal), literal)

    def test_slash_commands_belong_to_droid(self):
        for text in ("/compress", "/compact", "/compress keep next steps"):
            self.assertEqual(self.send(prompt("a", text)), prompt("a", text))
        for names in ((), ("compact", "compress", "other")):
            message = catalog("a", *names)
            self.assertEqual(self.send(message), message)
            for text in ("/compress", "/compact", "/other"):
                self.assertEqual(self.send(prompt("a", text)), prompt("a", text))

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
