# Android evidence on a physical device

Use this for a bug that only shows on real hardware (a foldable, an OEM skin, split screen)
reached over adb. For emulators in T3 Code, drive the device with the Device panel tools;
these helpers are for capture on a USB device. Source the helpers first:

```sh
. <skill>/scripts/android-evidence.sh
```

## Match the two builds

Install the unfixed build, capture every "before", then install the fixed build and repeat
the same steps: same device, panel, orientation, split layout, data, and checkpoint. Record
each APK's sha256 and source commit for the Validation section. If a build carries
debug-only logging, say so.

## Screenshots

- `ae_displays` lists panels; set `AE_DISPLAY` to the one you need (the inner and cover
  panels of a foldable are separate displays).
- `ae_screenshot before.png`, then crop both shots identically to the part that matters
  (`ffmpeg -i in.png -vf crop=w:h:x:y out.png`). Annotate the before shot with
  `scripts/annotate-before.swift`.

## Recordings with visible taps

```sh
ae_touches_on
ae_record_start 30 after.mp4
ae_tap_label "Thread title"           # finds the row by its label and finger-taps it
ae_still_tap 281 1302                 # optional control: a tap with no movement
ae_record_finish
ae_touches_restore
```

- Tap with `ae_finger_tap` or `ae_tap_label`, not `adb shell input tap`. A real finger moves
  a few pixels between down and up, and bugs where a press is cancelled on move (React
  Native Pressability) only show with that movement.
- Rows move between screens (an overlay sidebar reorders them), so find targets by label at
  tap time instead of hard-coding coordinates. Keep targets clear of floating bars.
- `screenrecord` caps at 180 s and records one display; keep each flow under that.
- Pick thumbnails (`ffmpeg -ss <t> -i in.mp4 -frames:v 1 thumb.png`) and frames that show
  no private data; check the whole video for secrets before uploading.

## Rotation and other state

- `ae_rotate 1` / `ae_rotate 0`. Auto-rotate can switch itself back on (it did after an app
  reinstall), which makes `user_rotation` a no-op; confirm with a screenshot.
- Before you finish, put back the settings you changed: `show_touches`,
  `accelerometer_rotation`, `user_rotation`, and any `overlay_display_devices` you added.
- To check an external-display case without a monitor:
  `adb shell settings put global overlay_display_devices 1280x800/160`, then
  `adb shell am start --display <id> -n <package>/<activity>`, and capture with the
  overlay's SurfaceFlinger id. Remove it with
  `adb shell settings delete global overlay_display_devices`.
