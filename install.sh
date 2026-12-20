#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$REPO_ROOT/skills"

TARGETS=(
  "$HOME/.claude/skills"
  "$HOME/.codex/skills"
  "$HOME/.gemini/config/skills"
)

T3_SETTINGS="$HOME/.t3/userdata/settings.json"
FACTORY_SETTINGS="$HOME/.factory/settings.json"

CHECK_ONLY=0
SKIP_DROID=0

for arg in "$@"; do
  case "$arg" in
    --check)
      CHECK_ONLY=1
      ;;
    --skip-droid)
      SKIP_DROID=1
      ;;
    -h|--help)
      echo "Usage: $0 [--check] [--skip-droid]"
      exit 0
      ;;
    *)
      echo "Usage: $0 [--check] [--skip-droid]" >&2
      exit 2
      ;;
  esac
done

drift=0
for skill_dir in "$SRC_DIR"/*/; do
  skill_name="$(basename "$skill_dir")"
  for target_root in "${TARGETS[@]}"; do
    dst="$target_root/$skill_name"
    if [[ "$CHECK_ONLY" -eq 1 ]]; then
      if [[ ! -d "$dst" ]]; then
        echo "MISSING: $dst"
        drift=1
      elif ! diff -qr "$skill_dir" "$dst" >/dev/null 2>&1; then
        echo "DIFFERS: $dst"
        diff -ru "$skill_dir" "$dst" || true
        drift=1
      fi
    else
      mkdir -p "$target_root"
      rm -rf "$dst"
      cp -R "${skill_dir%/}" "$dst"
    fi
  done
done

if [[ "$CHECK_ONLY" -eq 0 ]]; then
  echo "Synced all skills from $SRC_DIR to:"
  printf '  - %s\n' "${TARGETS[@]}"
fi

setup_droid_acp() {
  local missing=()

  if ! command -v python3 >/dev/null 2>&1; then
    missing+=("python3 is required to configure T3 Code settings. Install Python 3 and retry.")
  fi

  if ! command -v droid >/dev/null 2>&1 && [[ ! -x "$HOME/.local/bin/droid" ]]; then
    missing+=("Factory Droid CLI ('droid') is not installed or not on PATH.
    Install it with:
      curl -fsSL https://app.factory.ai/cli | sh
      # or on macOS: brew install --cask droid
    Ensure ~/.local/bin is on your PATH, then re-run ./install.sh.")
  elif ! command -v droid >/dev/null 2>&1 && [[ -x "$HOME/.local/bin/droid" ]]; then
    echo "NOTE: Found $HOME/.local/bin/droid, but it is not on PATH (add ~/.local/bin to PATH for CLI use outside T3 Code)." >&2
  fi

  if command -v python3 >/dev/null 2>&1; then
    if ! python3 - "$FACTORY_SETTINGS" <<'PY'
import json, os, sys
p = sys.argv[1]
if not os.path.isfile(p):
    sys.exit(1)
try:
    data = json.load(open(p, encoding="utf-8"))
except Exception:
    sys.exit(1)
providers = data.get("modelProviders") or []
has_chatgpt = any(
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

  if [[ ! -f "$T3_SETTINGS" ]]; then
    missing+=("T3 Code settings not found at $T3_SETTINGS.
    Install and launch T3 Code once so its settings file is created, then re-run ./install.sh.")
  fi

  if [[ "${#missing[@]}" -gt 0 ]]; then
    echo "" >&2
    echo "ERROR: Cannot set up Factory Droid ACP provider in T3 Code:" >&2
    for item in "${missing[@]}"; do
      echo "  - $item" >&2
    done
    echo "" >&2
    echo "Complete the setup above and re-run ./install.sh (or pass --skip-droid to skip Factory Droid ACP setup)." >&2
    return 1
  fi

  python3 - "$T3_SETTINGS" "$CHECK_ONLY" <<'PY'
import json, os, stat, sys, tempfile

path = sys.argv[1]
check_only = sys.argv[2] == "1"

try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception as exc:
    print(f"ERROR: Failed to parse {path}: {exc}", file=sys.stderr)
    sys.exit(1)

if not isinstance(data, dict):
    print(f"ERROR: Expected a JSON object in {path}", file=sys.stderr)
    sys.exit(1)

instances = data.get("providerInstances")
if not isinstance(instances, dict):
    instances = {}
    data["providerInstances"] = instances
existing = instances.get("acpRegistry_factory-droid")

is_valid = (
    isinstance(existing, dict)
    and existing.get("driver") == "acpRegistry"
    and existing.get("enabled") is True
    and isinstance(existing.get("config"), dict)
    and existing["config"].get("agentId") == "factory-droid"
)

if is_valid:
    if not check_only:
        print(f"Factory Droid ACP provider already configured in {path}.")
    sys.exit(0)

if check_only:
    if existing is None:
        print(f"MISSING: acpRegistry_factory-droid in {path}")
    else:
        print(f"MISCONFIGURED: acpRegistry_factory-droid in {path} (disabled or invalid config)")
    sys.exit(1)

entry = existing if isinstance(existing, dict) else {}
entry["driver"] = "acpRegistry"
entry.setdefault("displayName", "Factory Droid")
entry["enabled"] = True
cfg = entry.get("config") if isinstance(entry.get("config"), dict) else {}
cfg["agentId"] = "factory-droid"
cfg.setdefault("distribution", "auto")
cfg.setdefault(
    "registryIconUrl",
    "https://cdn.agentclientprotocol.com/registry/v1/latest/factory-droid.svg",
)
entry["config"] = cfg
instances["acpRegistry_factory-droid"] = entry

mode = stat.S_IMODE(os.stat(path).st_mode)
tmp_path = None
try:
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        dir=os.path.dirname(path),
        prefix=".settings.",
        suffix=".tmp",
        delete=False,
    ) as tmp:
        tmp_path = tmp.name
        json.dump(data, tmp, indent=2)
        tmp.write("\n")
    os.chmod(tmp_path, mode)
    os.replace(tmp_path, path)
except Exception:
    if tmp_path and os.path.exists(tmp_path):
        os.unlink(tmp_path)
    raise
print(f"Installed Factory Droid ACP provider (acpRegistry_factory-droid) in {path}.")
PY
}

droid_failed=0
if [[ "$SKIP_DROID" -eq 0 ]]; then
  if ! setup_droid_acp; then
    droid_failed=1
  fi
fi

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  if [[ "$drift" -ne 0 || "$droid_failed" -ne 0 ]]; then
    echo "Drift or missing setup detected. Run ./install.sh to sync." >&2
    exit 1
  fi
  if [[ "$SKIP_DROID" -eq 0 ]]; then
    echo "All installed skills and Factory Droid ACP config match $REPO_ROOT."
  else
    echo "All installed skills match $SRC_DIR."
  fi
else
  if [[ "$droid_failed" -ne 0 ]]; then
    exit 1
  fi
fi
