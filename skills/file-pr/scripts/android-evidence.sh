# Helpers for before/after evidence on a physical Android device over adb.
# Source it:  . <skill>/scripts/android-evidence.sh
# Then e.g.:  ae_touches_on; ae_record_start 30 out.mp4; ae_tap_label "Settings"; ae_record_finish; ae_touches_restore
#
# AE_DISPLAY: SurfaceFlinger display id to capture (see ae_displays). Defaults to the first panel.

ae_displays() { # list SurfaceFlinger display ids; foldables have one per panel
  adb shell dumpsys SurfaceFlinger --display-id
}

ae__display() {
  echo "${AE_DISPLAY:-$(adb shell dumpsys SurfaceFlinger --display-id | awk 'NR==1{print $2}')}"
}

ae_screenshot() { # ae_screenshot out.png
  adb exec-out screencap -p -d "$(ae__display)" > "$1"
}

ae_touches_on() { # show a dot for every touch; ae_touches_restore puts the old value back
  AE_TOUCHES_WAS=$(adb shell settings get system show_touches | tr -d '\r')
  adb shell settings put system show_touches 1
}

ae_touches_restore() {
  adb shell settings put system show_touches "${AE_TOUCHES_WAS/null/0}"
}

# A real finger always moves a little between down and up. `input tap` never does, which
# hides bugs where a press is cancelled on move (React Native Pressability, gesture slop).
ae_finger_tap() { # ae_finger_tap x y
  local x=$1 y=$2
  adb shell "input -d 0 motionevent DOWN $x $y; sleep 0.05; input -d 0 motionevent MOVE $((x+1)) $((y+1)); sleep 0.05; input -d 0 motionevent MOVE $((x+3)) $((y+2)); sleep 0.05; input -d 0 motionevent UP $((x+3)) $((y+2))"
}

ae_still_tap() { # control tap with no movement
  adb shell "input -d 0 motionevent DOWN $1 $2; sleep 0.1; input -d 0 motionevent UP $1 $2"
}

# Finds a node whose text or content description starts with $1 and finger-taps its centre.
# uiautomator dumps only the focused window: in split screen, tap an empty part of the app first.
ae_tap_label() { # ae_tap_label "Label prefix" [package-suffix]
  local xml=/tmp/ae-ui.xml point px py
  adb shell uiautomator dump /sdcard/ae-ui.xml >/dev/null 2>&1
  adb pull -q /sdcard/ae-ui.xml "$xml"
  point=$(python3 -I - "$1" "${2:-}" "$xml" <<'PY'
import re, sys, xml.etree.ElementTree as ET
label, pkg, path = sys.argv[1:4]
for n in ET.parse(path).iter("node"):
    text = n.get("text") or n.get("content-desc") or ""
    if text.startswith(label) and n.get("package", "").endswith(pkg):
        x1, y1, x2, y2 = map(int, re.findall(r"\d+", n.get("bounds")))
        print((x1 + x2) // 2, (y1 + y2) // 2)
        break
else:
    sys.exit(f"no node starting with {label!r}")
PY
) || return 1
  read -r px py <<< "$point"
  ae_finger_tap "$px" "$py"
  echo "tapped '$1' at $px $py"
}

ae_record_start() { # ae_record_start seconds out.mp4 (runs in the background)
  AE_REC_OUT=$2
  adb shell rm -f /sdcard/ae-rec.mp4
  adb shell screenrecord --display-id "$(ae__display)" --bit-rate 12000000 --time-limit "$1" /sdcard/ae-rec.mp4 &
  AE_REC_PID=$!
  sleep 1.5
}

ae_record_finish() { # waits for the time limit, then pulls the file (via /tmp: adb can't write some volumes)
  wait "$AE_REC_PID" || true
  adb pull -q /sdcard/ae-rec.mp4 /tmp/ae-rec.mp4 && mv -f /tmp/ae-rec.mp4 "$AE_REC_OUT" 2>/dev/null
  adb shell rm -f /sdcard/ae-rec.mp4
  ls -la "$AE_REC_OUT"
}

ae_rotate() { # ae_rotate 0|1|2|3 — turns auto-rotate off first; it can switch itself back on
  adb shell settings put system accelerometer_rotation 0
  adb shell settings put system user_rotation "$1"
}
