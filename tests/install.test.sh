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

t3_query() { # t3_query <home> <python expression over d>
  python3 -c 'import json,os,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if eval(sys.argv[2]) else 1)' \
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

bridge_runnable() {
  t3_query "$1" 'os.access(d["providerInstances"]["acpRegistry_factory-droid"]["config"]["commandPath"], os.X_OK)'
}

registry_default() {
  t3_query "$1" '"commandPath" not in d["providerInstances"]["acpRegistry_factory-droid"]["config"]'
}

# 9. The optional bridge must not replace another executable or change a normal sync.
h="$(new_home)"
with_droid "$h"
run "$h" "$h/bin:$BASE_PATH" --droid-bridge
expect "bridge requires T3 settings before installing" rc_is 1
expect "bridge failure installs no skills" test ! -e "$h/.factory/skills"
with_t3 "$h" '{"theme":"dark","extra":"\ud83d"}'
run "$h" "$h/bin:$BASE_PATH" --droid-bridge
expect "bridge installs successfully" rc_is 0
expect "bridge retains registry routing" t3_query "$h" \
  'd["theme"] == "dark" and d["providerInstances"]["acpRegistry_factory-droid"]["config"]["agentId"] == "factory-droid"'
expect "bridge preserves escaped settings" t3_query "$h" 'd["extra"] == "\ud83d"'
expect "bridge uses a runnable override" bridge_runnable "$h"
cp "$h/.t3/userdata/settings.json" "$h/bridge.json"
run "$h" "$h/bin:$BASE_PATH" --check --droid-bridge
expect "bridge check passes" rc_is 0
run "$h" "$h/bin:$BASE_PATH"
expect "normal sync preserves bridge" cmp "$h/bridge.json" "$h/.t3/userdata/settings.json"
run "$h" "$h/bin:$BASE_PATH" --no-droid-bridge --check
expect "check reports enabled bridge" rc_is 1
expect "check leaves bridge intact" cmp "$h/bridge.json" "$h/.t3/userdata/settings.json"
run "$h" "$h/bin:$BASE_PATH" --no-droid-bridge
expect "bridge removal succeeds" rc_is 0
expect "bridge removal restores registry default" registry_default "$h"
run "$h" "$h/bin:$BASE_PATH" --check --droid-bridge
expect "bridge check detects missing override" rc_is 1
with_t3 "$h" '{"providerInstances":{"acpRegistry_factory-droid":{"config":{"commandPath":"/custom"}}}}'
cp "$h/.t3/userdata/settings.json" "$h/custom.json"
for flag in --droid-bridge --no-droid-bridge; do
  run "$h" "$h/bin:$BASE_PATH" "$flag"
  expect "$flag refuses another executable override" rc_is 1
  expect "$flag leaves custom settings intact" cmp "$h/custom.json" "$h/.t3/userdata/settings.json"
done
ln -s "$REPO_ROOT/scripts/droid-acp" "$h/custom"
with_t3 "$h" "{\"providerInstances\":{\"acpRegistry_factory-droid\":{\"config\":{\"commandPath\":\"$h/custom\"}}}}"
run "$h" "$h/bin:$BASE_PATH" --no-droid-bridge
expect "a personal symlink to the bridge is not installer-owned" rc_is 1

# 10. Relocation must not strand the override or claim another checkout's executable.
h="$(new_home)"
with_droid "$h"
with_t3 "$h" '{}'
mkdir -p "$WORK/original/skills"
cp "$INSTALL" "$WORK/original/install.sh" || exit 1
cp -R "$REPO_ROOT/scripts" "$WORK/original/" || exit 1
cp -R "$REPO_ROOT/skills/council" "$WORK/original/skills/" || exit 1
ln -s "$WORK/original" "$WORK/link"
INSTALL="$WORK/link/install.sh"
run "$h" "$h/bin:$BASE_PATH" --droid-bridge
expect "bridge installs via symlink" rc_is 0
mv "$WORK/original" "$WORK/moved"
INSTALL="$WORK/moved/install.sh"
run "$h" "$h/bin:$BASE_PATH" --check
expect "check detects a stale managed bridge" rc_is 1
expect "check identifies missing executable" out_has "Missing or non-executable Droid bridge"
run "$h" "$h/bin:$BASE_PATH" --no-droid-bridge
expect "moved checkout can remove its former override" rc_is 0
expect "moved checkout restores default executable" registry_default "$h"
run "$h" "$h/bin:$BASE_PATH" --droid-bridge
mv "$WORK/moved" "$WORK/relocated"
INSTALL="$WORK/relocated/install.sh"
run "$h" "$h/bin:$BASE_PATH" --droid-bridge
expect "explicit enable repairs the moved bridge" rc_is 0
expect "repaired bridge points to a runnable executable" bridge_runnable "$h"
with_t3 "$h" '{"providerInstances":{"acpRegistry_factory-droid":{"config":{"commandPath":"/other/scripts/droid-acp"}}}}'
run "$h" "$h/bin:$BASE_PATH" --no-droid-bridge
expect "another override with the same filename is protected" rc_is 1
INSTALL="$REPO_ROOT/install.sh"

# 11. Install a disposable source tree, then retire one skill across all four
# harnesses. Only unchanged copies should disappear.
h="$(new_home)"
mkdir -p "$WORK/repo/skills" || exit 1
cp "$INSTALL" "$WORK/repo/install.sh" || exit 1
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

# 12. Bad arguments.
run "$h" "$BASE_PATH" --skip-droid --droid-bridge
expect "bridge conflicts with skipping Droid" rc_is 2
run "$h" "$BASE_PATH" --droid-bridge --no-droid-bridge
expect "conflicting bridge switches fail" rc_is 2
run "$(new_home)" "$BASE_PATH" --nope
expect "unknown flag exits 2" rc_is 2

echo
if [[ "$failures" -ne 0 ]]; then
  echo "$failures test(s) failed."
  exit 1
fi
echo "All install tests passed."
