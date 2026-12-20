"""Check the command T3 Code looks for without sending a model prompt."""

import json
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path


def timeout(signum, frame):
    raise TimeoutError


def discover(proc, cwd):
    def send(request_id, method, params):
        request = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        print(json.dumps(request), file=proc.stdin, flush=True)

    send(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}})
    capabilities = None
    session_id = None
    commands = {}
    for line in proc.stdout:
        message = json.loads(line)
        if "error" in message:
            return None
        if capabilities is None and message.get("id") == 1 and "result" in message:
            capabilities = message["result"]["agentCapabilities"].get("sessionCapabilities", {})
            send(2, "session/new", {"cwd": cwd, "mcpServers": []})
        elif capabilities is None:
            continue
        elif message.get("id") == 2 and "result" in message:
            session_id = message["result"]["sessionId"]
        elif message.get("method") == "session/update":
            params = message["params"]
            update = params["update"]
            if update.get("sessionUpdate") == "available_commands_update":
                # The notification can arrive before the session/new response.
                available = update["availableCommands"]
                if not isinstance(available, list):
                    return None
                commands[params["sessionId"]] = {item["name"] for item in available}

        if session_id and session_id in commands:
            if "close" in capabilities:
                send(3, "session/close", {"sessionId": session_id})
            return commands[session_id]


def probe():
    droid = Path(shutil.which("droid") or Path.home() / ".local/bin/droid").absolute()
    with tempfile.TemporaryDirectory() as cwd:
        settings = Path(cwd) / "settings.json"
        settings.write_text('{"hooks":{"hooksDisabled":true}}')
        args = [
            str(droid), "acp", "--no-cloud-sync", "--no-telemetry",
            "--require-folder-trust", "--settings", str(settings),
        ]
        with subprocess.Popen(
            args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True,
        ) as proc:
            signal.signal(signal.SIGALRM, timeout)
            signal.alarm(8)
            try:
                commands = discover(proc, cwd)
                proc.stdin.close()
                proc.wait(timeout=1)
                return commands
            finally:
                signal.alarm(0)
                if proc.poll() is None:
                    proc.kill()


if __name__ == "__main__":
    try:
        commands = probe()
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.TimeoutExpired):
        sys.exit(1)
    if commands is None:
        sys.exit(1)
    if "compact" in commands:
        print("Factory Droid ACP advertises /compact to T3 Code.")
    else:
        print("WARNING: Factory Droid ACP does not advertise /compact to T3 Code. "
              "Use /compress in the standalone Droid CLI.", file=sys.stderr)
