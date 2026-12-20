#!/usr/bin/env bash
# Runs install.sh against throwaway HOME directories. Never touches the real one.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL="$REPO_ROOT/install.sh"
WORK="$(mktemp -d)" || exit 1
trap 'rm -rf "$WORK"' EXIT

# A PATH with the system tools but no real droid.
BASE_PATH="/usr/bin:/bin"
failures=0
out=""
rc=0

run() { # run <home> <path> [install.sh args...]
  local home="$1" path="$2"
  shift 2
  out="$(HOME="$home" PATH="$path" "$INSTALL" "$@" 2>&1)"
  rc=$?
}

ok() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1"
  printf '%s\n' "$out" | sed 's/^/       /'
  failures=$((failures + 1))
}
expect() { # expect <description> <condition...>
  local desc="$1"
  shift
  if "$@"; then ok "$desc"; else fail "$desc"; fi
}
rc_is() { [[ "$rc" -eq "$1" ]]; }
out_has() { [[ "$out" == *"$1"* ]]; }
out_lacks() { [[ "$out" != *"$1"* ]]; }

new_home() { mktemp -d "$WORK/home.XXXXXX"; }

with_droid() { # stub droid CLI + connected ChatGPT provider
  local home="$1"
  mkdir -p "$home/bin" "$home/.factory"
  printf '#!/bin/sh\nexit 0\n' > "$home/bin/droid"
  chmod +x "$home/bin/droid"
  echo '{"modelProviders":[{"id":"chatgpt","type":"chatgpt"}]}' > "$home/.factory/settings.json"
}

with_t3() { # with_t3 <home> <settings json>
  mkdir -p "$1/.t3/userdata"
  printf '%s\n' "$2" > "$1/.t3/userdata/settings.json"
  chmod 600 "$1/.t3/userdata/settings.json"
}

with_acp() {
  with_droid "$1"
  cat > "$1/bin/droid" <<'PY'
#!/usr/bin/env python3
import json, sys
from pathlib import Path

home = Path.home()
mode = (home / "mode").read_text().strip()
assert sys.argv[1] == "acp" and "--no-cloud-sync" in sys.argv
assert json.loads(Path(sys.argv[sys.argv.index("--settings") + 1]).read_text())["hooks"]["hooksDisabled"]

def reply(**data):
    print(json.dumps({"jsonrpc": "2.0", **data}), flush=True)

def update(session, name):
    reply(method="session/update", params={"sessionId": session, "update": {
        "sessionUpdate": "available_commands_update", "availableCommands": [{"name": name}]}})

with (home / "calls").open("a") as log:
    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        print(method, file=log, flush=True)
        if method == "initialize":
            reply(id=request["id"], result={"agentCapabilities": {"sessionCapabilities": {"close": {}}}})
        elif method == "session/new":
            assert Path(request["params"]["cwd"]).resolve() == Path.cwd()
            assert request["params"]["mcpServers"] == []
            if mode == "error":
                reply(id=request["id"], error={"code": -32000, "message": "private diagnostic"})
                break
            update("other", "compact")
            if mode == "compact":
                update("test", mode)
            reply(id=request["id"], result={"sessionId": "test"})
            if mode != "compact":
                update("test", mode)
        elif method == "session/close":
            assert request["params"]["sessionId"] == "test"
            reply(id=request["id"], result={})
        else:
            sys.exit(1)
PY
}

t3_query() { # t3_query <home> <python expression over d>
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if eval(sys.argv[2]) else 1)' \
    "$1/.t3/userdata/settings.json" "$2"
}

# 1. Missing prerequisites: fail with instructions and install nothing.
h="$(new_home)"
run "$h" "$BASE_PATH"
expect "missing droid exits 1" rc_is 1
expect "missing droid prints install instructions" out_has "app.factory.ai/cli"
expect "missing droid names the ChatGPT provider" out_has "ChatGPT/Codex provider is not configured"
expect "missing droid installs nothing" test ! -e "$h/.claude/skills"
expect "missing droid creates no Factory skills" test ! -e "$h/.factory/skills"

# 2. --skip-droid installs skills only.
h="$(new_home)"
run "$h" "$BASE_PATH" --skip-droid
expect "--skip-droid exits 0" rc_is 0
expect "--skip-droid syncs skills" test -f "$h/.codex/skills/sol-loop/SKILL.md"
expect "--skip-droid does not create Factory files" test ! -e "$h/.factory"
run "$h" "$BASE_PATH" --check --skip-droid
expect "--check --skip-droid passes after install" rc_is 0
run "$h" "$BASE_PATH" --check
expect "--check without droid fails" rc_is 1

# 3. Droid present, no T3 Code: install succeeds with a note.
h="$(new_home)"
with_droid "$h"
run "$h" "$h/bin:$BASE_PATH"
expect "droid without T3 Code exits 0" rc_is 0
expect "droid without T3 Code prints a note" out_has "T3 Code settings not found"
expect "no ACP warning without T3 Code" out_lacks "/compact"
factory="$h/.factory/skills"
expect "Factory receives full-send without T3 Code" test -f "$factory/full-send/SKILL.md"
expect "Factory receives executable helpers" test -x "$factory/babysit-pr/scripts/pr-wait"
expect "Factory gets its own manifest" test -f "$factory/.dstack-manifest"
run "$h" "$h/bin:$BASE_PATH" --check
expect "--check passes without T3 Code" rc_is 0

# 4. Droid in ~/.local/bin but off PATH still counts.
h="$(new_home)"
with_droid "$h"
mkdir -p "$h/.local/bin"
mv "$h/bin/droid" "$h/.local/bin/droid"
run "$h" "$BASE_PATH"
expect "off-PATH droid exits 0" rc_is 0
expect "off-PATH droid prints PATH note" out_has "not on PATH"

# 5. T3 Code present: provider is added, other settings and mode are kept.
h="$(new_home)"
with_droid "$h"
with_t3 "$h" '{"theme":"dark","providerInstances":{"codex":{"enabled":true}}}'
run "$h" "$h/bin:$BASE_PATH" --check
expect "--check fails before provider is added" rc_is 1
expect "--check reports the missing provider" out_has "MISSING: acpRegistry_factory-droid"
run "$h" "$h/bin:$BASE_PATH"
expect "install with T3 Code exits 0" rc_is 0
expect "Factory receives routing skill with T3 Code" test -f "$h/.factory/skills/model-routing/SKILL.md"
expect "provider is added and enabled" t3_query "$h" \
  'd["providerInstances"]["acpRegistry_factory-droid"]["enabled"] is True and d["providerInstances"]["acpRegistry_factory-droid"]["config"]["agentId"] == "factory-droid"'
expect "existing settings are preserved" t3_query "$h" \
  'd["theme"] == "dark" and d["providerInstances"]["codex"] == {"enabled": True}'
expect "settings file mode stays 600" python3 -c \
  'import os,stat,sys; sys.exit(0 if stat.S_IMODE(os.stat(sys.argv[1]).st_mode) == 0o600 else 1)' \
  "$h/.t3/userdata/settings.json"
run "$h" "$h/bin:$BASE_PATH" --check
expect "--check passes after provider is added" rc_is 0
expect "no ACP response gives an inconclusive warning" out_has "Could not verify"

# Command discovery is advisory. /compress alone is not T3 Code's /compact.
h="$(new_home)"
with_acp "$h"
with_t3 "$h" '{}'
echo compress > "$h/mode"
run "$h" "$h/bin:$BASE_PATH"
expect "missing /compact does not block installation" rc_is 0
expect "only this session's compact command counts" out_has "does not advertise /compact"
expect "probe never sends a prompt" test "$(cat "$h/calls")" = $'initialize\nsession/new\nsession/close'
cp "$h/.t3/userdata/settings.json" "$h/before.json"
echo compact > "$h/mode"
run "$h" "$h/bin:$BASE_PATH" --check
expect "advertised /compact passes --check" rc_is 0
expect "early command update is recognized" out_has "Factory Droid ACP advertises /compact"
expect "ACP check preserves T3 settings" cmp "$h/before.json" "$h/.t3/userdata/settings.json"
echo error > "$h/mode"
run "$h" "$h/bin:$BASE_PATH" --check
expect "ACP failure does not block --check" rc_is 0
expect "ACP failure is not reported as missing support" out_has "Could not verify"
expect "ACP error details remain private" out_lacks "private diagnostic"
rm "$h/calls"
run "$h" "$h/bin:$BASE_PATH" --skip-droid
run "$h" "$h/bin:$BASE_PATH" --check --skip-droid
expect "--skip-droid never starts ACP" test ! -e "$h/calls"
mkdir -p "$h/.local/bin"
mv "$h/bin/droid" "$h/.local/bin/droid"
echo compact > "$h/mode"
run "$h" "$BASE_PATH" --check
expect "off-PATH Droid can report /compact" out_has "Factory Droid ACP advertises /compact"

# 6. A disabled provider is re-enabled; null providerInstances is handled.
h="$(new_home)"
with_droid "$h"
with_t3 "$h" '{"providerInstances":{"acpRegistry_factory-droid":{"driver":"acpRegistry","enabled":false,"config":{"agentId":"factory-droid"}}}}'
run "$h" "$h/bin:$BASE_PATH"
expect "disabled provider is re-enabled" t3_query "$h" \
  'd["providerInstances"]["acpRegistry_factory-droid"]["enabled"] is True'
h="$(new_home)"
with_droid "$h"
with_t3 "$h" '{"providerInstances":null}'
run "$h" "$h/bin:$BASE_PATH"
expect "null providerInstances exits 0" rc_is 0

# 7. Malformed T3 Code settings: clean error, no traceback.
h="$(new_home)"
with_droid "$h"
with_t3 "$h" '{not json'
run "$h" "$h/bin:$BASE_PATH"
expect "malformed settings exits 1" rc_is 1
expect "malformed settings prints a parse error" out_has "Failed to parse"
expect "malformed settings prints no traceback" out_lacks "Traceback"
expect "malformed settings install no skills" test ! -e "$h/.claude/skills"
with_t3 "$h" '{"providerInstances":[{"custom":"keep me"}]}'
cp "$h/.t3/userdata/settings.json" "$h/original.json"
run "$h" "$h/bin:$BASE_PATH"
expect "unexpected providerInstances type exits 1" rc_is 1
expect "providerInstances error explains the required type" out_has "providerInstances to be an object or null"
expect "unexpected providerInstances are preserved" cmp "$h/original.json" "$h/.t3/userdata/settings.json"
expect "invalid providerInstances install no skills" test ! -e "$h/.codex/skills"
run "$h" "$h/bin:$BASE_PATH" --check
expect "--check rejects unexpected providerInstances" out_has "providerInstances to be an object or null"
expect "--check also reports missing skills" out_has "MISSING: $h/.codex/skills/sol-loop"
run "$h" "$h/bin:$BASE_PATH" --skip-droid
expect "--skip-droid bypasses invalid T3 settings" rc_is 0
expect "--skip-droid leaves settings untouched" cmp "$h/original.json" "$h/.t3/userdata/settings.json"
with_t3 "$h" '{"providerInstances":{"acpRegistry_factory-droid":{"config":["keep me"]}}}'
cp "$h/.t3/userdata/settings.json" "$h/original.json"
run "$h" "$h/bin:$BASE_PATH"
expect "unexpected Droid config type exits 1" rc_is 1
expect "invalid nested config is preserved" cmp "$h/original.json" "$h/.t3/userdata/settings.json"

# 8. Protect existing Factory skills before configuring T3 or syncing any target.
h="$(new_home)"
with_droid "$h"
with_t3 "$h" '{}'
factory="$h/.factory/skills"
mkdir -p "$factory/full-send" "$factory/unrelated"
echo "personal" > "$factory/full-send/SKILL.md"
run "$h" "$h/bin:$BASE_PATH"
expect "unmanaged Factory name collision stops install" rc_is 1
expect "collision identifies the skill" out_has "$factory/full-send"
expect "personal skill survives" grep -qx personal "$factory/full-send/SKILL.md"
expect "collision stops before syncing any target" test ! -e "$h/.claude/skills"
expect "collision leaves T3 unchanged" t3_query "$h" 'd == {}'
mv "$factory/full-send" "$h/personal" || exit 1
run "$h" "$h/bin:$BASE_PATH"
expect "install succeeds after moving personal skill" rc_is 0
echo "edited" >> "$factory/full-send/SKILL.md"
mv "$factory/sol-loop" "$h/missing" || exit 1
run "$h" "$h/bin:$BASE_PATH" --check
expect "Factory drift fails check" rc_is 1
expect "check reports edited Factory skill" out_has "DIFFERS: $factory/full-send"
expect "check reports missing Factory skill" out_has "MISSING: $factory/sol-loop"
run "$h" "$h/bin:$BASE_PATH" --skip-droid --check
expect "skip check ignores Factory drift" rc_is 0
run "$h" "$h/bin:$BASE_PATH" --skip-droid
expect "skip install leaves Factory edits untouched" grep -qx edited "$factory/full-send/SKILL.md"
expect "skip install leaves missing Factory skill alone" test ! -e "$factory/sol-loop"
run "$h" "$h/bin:$BASE_PATH"
expect "normal install repairs Factory drift" rc_is 0
expect "unrelated Factory skills survive" test -d "$factory/unrelated"
run "$h" "$h/bin:$BASE_PATH" --check
expect "Factory check passes after repair" rc_is 0
mv "$factory/full-send" "$h/managed" || exit 1
ln -s "$h/personal" "$factory/full-send" || exit 1
run "$h" "$h/bin:$BASE_PATH"
expect "Factory refuses a symlink replacing a managed skill" rc_is 1
expect "Factory leaves the symlink intact" test -L "$factory/full-send"

# 9. Install a disposable source tree, then retire one skill across all four
# harnesses. Only unchanged copies should disappear.
h="$(new_home)"
mkdir -p "$WORK/repo/skills" "$WORK/repo/scripts" || exit 1
cp "$INSTALL" "$WORK/repo/install.sh" || exit 1
cp "$REPO_ROOT/scripts/check-droid-compact.py" "$WORK/repo/scripts/" || exit 1
cp -R "$REPO_ROOT/skills/sol-loop" "$WORK/repo/skills/" || exit 1
cp -R "$REPO_ROOT/skills/council" "$WORK/repo/skills/retired-skill" || exit 1
cp -R "$REPO_ROOT/skills/full-stop" "$WORK/repo/skills/retired-edited" || exit 1
INSTALL="$WORK/repo/install.sh"
with_droid "$h"
run "$h" "$h/bin:$BASE_PATH"
expect "fixture installed before retirement" rc_is 0
factory="$h/.factory/skills"
claude="$h/.claude/skills"
codex="$h/.codex/skills"
gemini="$h/.gemini/config/skills"
mv "$WORK/repo/skills/retired-skill" "$WORK/retired-skill" || exit 1
mv "$WORK/repo/skills/retired-edited" "$WORK/retired-edited" || exit 1
echo "personal" >> "$factory/retired-edited/SKILL.md"
echo "local edit" >> "$codex/retired-skill/SKILL.md"
echo "local notes" > "$gemini/retired-skill/notes.txt"
mkdir -p "$claude/someone-elses-skill" "$claude/legacy-skill"
echo "legacy-skill" >> "$claude/.dstack-manifest"
cp "$claude/.dstack-manifest" "$h/original-manifest"
echo "edited" >> "$h/.claude/skills/sol-loop/SKILL.md"
with_t3 "$h" '{bad json'
run "$h" "$h/bin:$BASE_PATH"
expect "invalid settings prevent pruning" test -d "$claude/retired-skill"
expect "invalid settings prevent overwriting skills" grep -qx edited "$claude/sol-loop/SKILL.md"
expect "invalid settings keep the old manifest" cmp "$h/original-manifest" "$claude/.dstack-manifest"
run "$h" "$BASE_PATH" --check --skip-droid
expect "--check fails on drift" rc_is 1
expect "--check detects an edited skill" out_has "DIFFERS: $h/.claude/skills/sol-loop"
expect "--check detects a stale skill" out_has "STALE: $h/.claude/skills/retired-skill"
expect "--check does not prune" test -d "$claude/retired-skill"
expect "--check keeps the old manifest" cmp "$h/original-manifest" "$claude/.dstack-manifest"
run "$h" "$BASE_PATH" --skip-droid
expect "install succeeds with preserved retired skills" rc_is 0
expect "install removes the unchanged retired skill" test ! -e "$claude/retired-skill"
expect "install warns about a modified retired skill" out_has "WARNING: Kept $codex/retired-skill"
expect "install preserves edited files" grep -qx "local edit" "$codex/retired-skill/SKILL.md"
expect "install preserves extra files" grep -qx "local notes" "$gemini/retired-skill/notes.txt"
expect "install keeps retired skills lacking a digest" test -d "$claude/legacy-skill"
expect "install warns about an unverifiable retired skill" out_has "WARNING: Kept $claude/legacy-skill"
expect "install keeps other tools' skills" test -d "$h/.claude/skills/someone-elses-skill"
run "$h" "$BASE_PATH" --check --skip-droid
expect "--check ignores preserved copies after re-install" rc_is 0
expect "skip install does not prune Factory" test -d "$factory/retired-skill"
with_t3 "$h" '{}'
run "$h" "$h/bin:$BASE_PATH"
expect "retired Factory skill pruned on normal install" test ! -e "$factory/retired-skill"
expect "modified retired Factory skill preserved" grep -qx personal "$factory/retired-edited/SKILL.md"
expect "Factory pruning succeeds" rc_is 0

# 10. Bad arguments.
run "$(new_home)" "$BASE_PATH" --nope
expect "unknown flag exits 2" rc_is 2

echo
if [[ "$failures" -ne 0 ]]; then
  echo "$failures test(s) failed."
  exit 1
fi
echo "All install tests passed."
