#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$REPO_ROOT/skills"

TARGETS=(
  "$HOME/.claude/skills"
  "$HOME/.codex/skills"
  "$HOME/.gemini/config/skills"
)

# Each line records a skill name and its installed tree digest, separated by a
# tab. A legacy name-only line never authorizes deletion.
MANIFEST_NAME=".dstack-manifest"

T3_SETTINGS="$HOME/.t3/userdata/settings.json"
FACTORY_SETTINGS="$HOME/.factory/settings.json"
FACTORY_SKILLS="$HOME/.factory/skills"

CHECK_ONLY=0
SKIP_DROID=0
BRIDGE=keep
USAGE="Usage: $0 [--check] [--skip-droid | --droid-bridge | --no-droid-bridge]"

for arg in "$@"; do
  case "$arg" in
    --check)
      CHECK_ONLY=1
      ;;
    --skip-droid)
      SKIP_DROID=1
      ;;
    --droid-bridge|--no-droid-bridge)
      if [[ "$BRIDGE" != keep && "$BRIDGE" != "$arg" ]]; then
        echo "$USAGE" >&2
        exit 2
      fi
      BRIDGE="$arg"
      ;;
    -h|--help)
      echo "$USAGE"
      exit 0
      ;;
    *)
      echo "$USAGE" >&2
      exit 2
      ;;
  esac
done
if [[ "$SKIP_DROID" -eq 1 && "$BRIDGE" != keep ]]; then
  echo "$USAGE" >&2
  exit 2
fi

# Factory Droid prerequisites. Runs before anything is installed.
check_droid_prereqs() {
  local missing=()

  if ! command -v python3 >/dev/null 2>&1; then
    missing+=("python3 is required to read Factory Droid and T3 Code settings. Install Python 3 and retry.")
  fi

  if ! command -v droid >/dev/null 2>&1; then
    if [[ -x "$HOME/.local/bin/droid" ]]; then
      echo "NOTE: Found $HOME/.local/bin/droid, but it is not on PATH." >&2
    else
      missing+=("Factory Droid CLI ('droid') is not installed or not on PATH.
    Install it with:
      curl -fsSL https://app.factory.ai/cli | sh
      # or on macOS: brew install --cask droid
    Ensure ~/.local/bin is on your PATH.")
    fi
  fi

  if command -v python3 >/dev/null 2>&1; then
    if ! python3 - "$FACTORY_SETTINGS" <<'PY'
import json, os, sys
p = sys.argv[1]
if not os.path.isfile(p):
    sys.exit(1)
try:
    with open(p, encoding="utf-8") as f:
        data = json.load(f)
except Exception:
    sys.exit(1)
providers = data.get("modelProviders") if isinstance(data, dict) else None
has_chatgpt = isinstance(providers, list) and any(
    isinstance(item, dict) and (item.get("id") == "chatgpt" or item.get("type") == "chatgpt")
    for item in providers
)
sys.exit(0 if has_chatgpt else 1)
PY
    then
      missing+=("ChatGPT/Codex provider is not configured in $FACTORY_SETTINGS.
    Run 'droid' and sign in / connect your ChatGPT/Codex subscription so
    custom:chatgpt/* models are available.")
    fi
  fi

  if [[ "${#missing[@]}" -gt 0 ]]; then
    echo "ERROR: Factory Droid is not set up for OpenAI (custom:chatgpt/*) models:" >&2
    for item in "${missing[@]}"; do
      echo "  - $item" >&2
    done
    echo "" >&2
    return 1
  fi
}

# Add or verify Factory Droid ACP when T3 Code is configured.
configure_t3_droid() {
  if [[ -e "$T3_SETTINGS" && ! -f "$T3_SETTINGS" ]]; then
    echo "ERROR: Expected a settings file at $T3_SETTINGS." >&2
    return 1
  fi
  if [[ ! -f "$T3_SETTINGS" ]]; then
    if [[ "$BRIDGE" != keep ]]; then
      echo "ERROR: T3 Code settings not found at $T3_SETTINGS. Launch T3 Code first." >&2
      return 1
    fi
    echo "NOTE: T3 Code settings not found at $T3_SETTINGS; skipping its Factory Droid ACP provider." >&2
    echo "      Outside T3 Code, skills use native delegation. Re-run ./install.sh after launching T3 Code once." >&2
    return 0
  fi

  python3 - "$T3_SETTINGS" "$CHECK_ONLY" "$BRIDGE" "$REPO_ROOT/scripts/droid-acp" <<'PY'
import json, os, stat, sys, tempfile

path = sys.argv[1]
check_only = sys.argv[2] == "1"
bridge, executable = sys.argv[3:]
executable = os.path.realpath(executable)

try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception as exc:
    print(f"ERROR: Failed to parse {path}: {exc}", file=sys.stderr)
    sys.exit(1)

if not isinstance(data, dict):
    print(f"ERROR: Expected a JSON object in {path}", file=sys.stderr)
    sys.exit(1)

def optional_object(parent, key):
    value = parent.get(key)
    if value is not None and not isinstance(value, dict):
        sys.exit(f"ERROR: Expected {key} to be an object or null in {path}. "
                 "Fix the settings or use --skip-droid.")
    return value

instances = optional_object(data, "providerInstances") or {}
existing = optional_object(instances, "acpRegistry_factory-droid")
entry = existing or {}
cfg = optional_object(entry, "config") or {}

override = cfg.get("commandPath")
if override is None:
    override = ""
if not isinstance(override, str):
    sys.exit("ERROR: Expected a string for the Factory Droid executable override.")

# Remember the exact override we set, not just its filename. After a move the
# old path no longer resolves, and a different user's droid-acp is not ours.
receipt = os.path.join(os.path.dirname(path), ".dstack-droid-bridge")
previous = None
if os.path.lexists(receipt):
    if os.path.islink(receipt) or not os.path.isfile(receipt):
        sys.exit(f"ERROR: Expected a regular file at {receipt}.")
    try:
        with open(receipt, encoding="utf-8") as f:
            previous = json.load(f)["commandPath"]
        if not isinstance(previous, str) or not previous.endswith("/scripts/droid-acp"):
            raise ValueError("invalid bridge path")
    except (OSError, ValueError, TypeError, KeyError) as exc:
        sys.exit(f"ERROR: Cannot verify {receipt}: {exc}")

managed = override == previous
if bridge != "keep" and (cfg.get("source") == "local" or (override and not managed)):
    sys.exit("ERROR: Refusing to change a custom Factory Droid executable. "
             "Check the provider's Executable override in T3 Code.")
target = override
if bridge == "--droid-bridge":
    target = executable
elif bridge == "--no-droid-bridge":
    target = ""
change_bridge = target != override
if target and (managed or change_bridge) and not (os.path.isfile(target) and os.access(target, os.X_OK)):
    sys.exit(f"ERROR: Missing or non-executable Droid bridge: {target}. "
             "Run ./install.sh --droid-bridge to repair or --no-droid-bridge to remove it.")

is_valid = (
    entry.get("driver") == "acpRegistry"
    and entry.get("enabled") is True
    and cfg.get("agentId") == "factory-droid"
)

if is_valid and not change_bridge:
    if not check_only:
        print(f"Factory Droid ACP provider already configured in {path}.")
    sys.exit(0)

if check_only:
    if change_bridge:
        print(f"DIFFERS: Factory Droid executable override in {path} (expected {bridge})")
    elif existing is None:
        print(f"MISSING: acpRegistry_factory-droid in {path}")
    else:
        print(f"MISCONFIGURED: acpRegistry_factory-droid in {path} (disabled or invalid config)")
    sys.exit(1)

entry["driver"] = "acpRegistry"
entry.setdefault("displayName", "Factory Droid")
entry["enabled"] = True
cfg["agentId"] = "factory-droid"
if change_bridge:
    if target:
        cfg["commandPath"] = target
    else:
        cfg.pop("commandPath")
cfg.setdefault("distribution", "auto")
cfg.setdefault(
    "registryIconUrl",
    "https://cdn.agentclientprotocol.com/registry/v1/latest/factory-droid.svg",
)
entry["config"] = cfg
instances["acpRegistry_factory-droid"] = entry
data["providerInstances"] = instances

def write_json(destination, value, mode):
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=os.path.dirname(destination),
            prefix=".settings.", suffix=".tmp", delete=False,
        ) as tmp:
            tmp_path = tmp.name
            json.dump(value, tmp, indent=2)
            tmp.write("\n")
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, destination)
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)

try:
    if change_bridge and target:
        write_json(receipt, {"commandPath": target}, 0o600)
    try:
        write_json(path, data, stat.S_IMODE(os.stat(path).st_mode))
    except OSError:
        # A failed relocation must not lose ownership of the old override.
        if change_bridge and target:
            if previous is None:
                os.unlink(receipt)
            else:
                write_json(receipt, {"commandPath": previous}, 0o600)
        raise
except OSError as exc:
    sys.exit(f"ERROR: Could not update Factory Droid configuration: {exc}")
if change_bridge and not target:
    try:
        os.unlink(receipt)
    except OSError as exc:
        print(f"WARNING: Could not remove {receipt}: {exc}", file=sys.stderr)
print(f"Installed Factory Droid ACP provider (acpRegistry_factory-droid) in {path}.")
if change_bridge:
    print(f"Droid executable: {target or 'T3 Code registry default'}")
print("Restart T3 Code if it is running so it picks up the new provider.")
PY
}

# Hash names, modes, directories and file contents. Never follow links or read
# special files. Without a reliable digest, keep the skill on retirement.
skill_manifest() {
  if ! command -v python3 >/dev/null 2>&1; then
    # --skip-droid also works on machines without Python.
    for dir in "$@"; do basename "$dir"; done
    return
  fi

  python3 - "$@" <<'PY'
import hashlib, os, stat, sys
from pathlib import Path

def digest(path):
    mode = path.lstat().st_mode
    tree = hashlib.sha256(str(mode).encode() + b"\0")
    if stat.S_ISDIR(mode):
        for child in sorted(path.iterdir()):
            tree.update(os.fsencode(child.name) + b"\0" + digest(child))
    elif stat.S_ISREG(mode):
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(65536), b""):
                tree.update(block)
    else:
        raise OSError(f"unsupported file type at {path}")
    return tree.digest()

for arg in sys.argv[1:]:
    path = Path(arg)
    try:
        print(path.name, digest(path).hex(), sep="\t")
    except OSError as exc:
        print(f"WARNING: Cannot verify {path}: {exc}", file=sys.stderr)
        print(path.name)
PY
}

skill_names=()
for skill_dir in "$SRC_DIR"/*/; do
  if [[ ! -f "$skill_dir/SKILL.md" ]]; then
    echo "ERROR: Missing SKILL.md in $skill_dir. Check the source checkout." >&2
    exit 1
  fi
  skill_names+=("$(basename "$skill_dir")")
done

# Factory can already contain personal or imported skills. Only replace
# directories recorded by this installer, even when adding a skill later.
check_factory_paths() {
  local manifest="$FACTORY_SKILLS/$MANIFEST_NAME" name dst
  if [[ -L "$manifest" || ( -e "$manifest" && ! -f "$manifest" ) ]]; then
    echo "ERROR: Expected a regular file at $manifest. Move it aside or use --skip-droid." >&2
    return 1
  fi
  for name in "${skill_names[@]}"; do
    dst="$FACTORY_SKILLS/$name"
    [[ -e "$dst" || -L "$dst" ]] || continue
    if [[ -d "$dst" && ! -L "$dst" && -f "$manifest" ]] &&
       cut -f1 "$manifest" | grep -Fx -- "$name" >/dev/null; then
      continue
    fi
    echo "ERROR: Refusing to replace unmanaged Factory skill at $dst." >&2
    echo "Move it aside or rename it before installing, or use --skip-droid." >&2
    return 1
  done
}

# Detect invalid settings before copying or pruning any skills. In check mode
# continue after errors so drift in the installed copies is reported too.
droid_failed=0
if [[ "$SKIP_DROID" -eq 0 ]]; then
  check_factory_paths || exit 1
  TARGETS+=("$FACTORY_SKILLS")
  if ! check_droid_prereqs || ! configure_t3_droid; then
    if [[ "$CHECK_ONLY" -eq 0 ]]; then
      echo "Nothing was installed. Complete the setup above and re-run ./install.sh," >&2
      echo "or pass --skip-droid to install the skills without Factory Droid." >&2
      exit 1
    fi
    droid_failed=1
  fi
fi

drift=0
for target_root in "${TARGETS[@]}"; do
  manifest="$target_root/$MANIFEST_NAME"

  # Skills this script installed earlier that no longer exist in the repo.
  if [[ -f "$manifest" ]]; then
    while IFS=$'\t' read -r old_name old_digest; do
      [[ -n "$old_name" && "$old_name" != */* && "$old_name" != .* ]] || continue
      retired="$target_root/$old_name"
      [[ ! -d "$SRC_DIR/$old_name" && ( -e "$retired" || -L "$retired" ) ]] || continue
      if [[ "$CHECK_ONLY" -eq 1 ]]; then
        echo "STALE: $retired (no longer in $SRC_DIR)"
        drift=1
      elif [[ -d "$retired" && ! -L "$retired" && "$old_digest" =~ ^[0-9a-f]{64}$ ]] &&
           current="$(skill_manifest "$retired")" && [[ "$current" == "$old_name"$'\t'"$old_digest" ]]; then
        rm -rf "${target_root:?}/$old_name"
        echo "Removed stale skill: $retired"
      else
        echo "WARNING: Kept $retired (modified or unverified). Review and remove it manually if unwanted." >&2
      fi
    done < "$manifest"
  fi

  installed=()
  for skill_name in "${skill_names[@]}"; do
    src="$SRC_DIR/$skill_name"
    dst="$target_root/$skill_name"
    if [[ "$CHECK_ONLY" -eq 1 ]]; then
      if [[ ! -d "$dst" ]]; then
        echo "MISSING: $dst"
        drift=1
      elif ! diff -qr "$src" "$dst" >/dev/null 2>&1; then
        echo "DIFFERS: $dst"
        diff -ru "$src" "$dst" || true
        drift=1
      fi
    else
      mkdir -p "$target_root"
      rm -rf "$dst"
      cp -R "$src" "$dst"
      installed+=("$dst")
    fi
  done

  if [[ "$CHECK_ONLY" -eq 0 ]]; then
    tmp_manifest="$(mktemp "$target_root/.dstack-manifest.XXXXXX")"
    skill_manifest "${installed[@]}" > "$tmp_manifest"
    mv -f "$tmp_manifest" "$manifest"
  fi
done

if [[ "$CHECK_ONLY" -eq 0 ]]; then
  echo "Synced all skills from $SRC_DIR to:"
  printf '  - %s\n' "${TARGETS[@]}"
fi

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  if [[ "$drift" -ne 0 || "$droid_failed" -ne 0 ]]; then
    echo "Drift or missing setup detected. Run ./install.sh to sync." >&2
    exit 1
  fi
  if [[ "$SKIP_DROID" -eq 0 ]]; then
    echo "All installed skills and Factory Droid setup match $REPO_ROOT."
  else
    echo "All installed skills match $SRC_DIR."
  fi
fi
