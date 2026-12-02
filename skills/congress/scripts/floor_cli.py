#!/usr/bin/env python3
"""Atomic, flock-protected Congressional Floor Discussion CLI.

Authoritative store: `floor_messages.jsonl` (plus `.floor_meta.json` for header
metadata). `FLOOR_TRANSCRIPT.md` and `floor_speeches/msg_NNN_<speaker>.md` are
derived artifacts committed transactionally with rollback on failure.

Workspace directory resolution:
  1. --dir <path> (subcommand flag overrides top-level flag; blank fails closed)
  2. CONGRESS_DIR environment variable (if set and non-blank)
  3. ./.congress
"""

from __future__ import annotations

import argparse
import collections
import datetime
import json
import os
import re
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fail-closed path
    fcntl = None  # type: ignore[assignment]

KINDS = (
    "PROCLAMATION",
    "SPEECH",
    "REBUTTAL",
    "QUESTION",
    "COALITION",
    "POINT_OF_ORDER",
    "CONCESSION",
    "AMENDMENT",
    "RULING",
)

DEFAULT_TITLE = "Congressional Record: Live Floor Debate"
SPEECH_FILE_RE = re.compile(r"^msg_(\d+)_.+\.md$")


class FloorError(Exception):
    """Expected operational, validation, or integrity failure."""

    def __init__(self, message: str, exit_code: int = 1) -> None:
        super().__init__(message)
        self.exit_code = exit_code


def has_lone_surrogate(text: str) -> bool:
    try:
        text.encode("utf-8")
        return False
    except UnicodeEncodeError:
        return True


def value_has_lone_surrogate(value: Any) -> bool:
    if isinstance(value, str):
        return has_lone_surrogate(value)
    if isinstance(value, dict):
        return any(value_has_lone_surrogate(k) or value_has_lone_surrogate(v) for k, v in value.items())
    if isinstance(value, list):
        return any(value_has_lone_surrogate(item) for item in value)
    return False


def safe_stdout_text(text: str) -> str:
    return text.encode("utf-8", errors="backslashreplace").decode("utf-8")


def require_nonempty_text(value: str, label: str) -> str:
    if not isinstance(value, str):
        raise FloorError(f"Invalid {label}: expected string")
    if has_lone_surrogate(value):
        raise FloorError(f"Invalid {label}: contains invalid UTF-8 surrogate code point")
    cleaned = value.strip()
    if not cleaned:
        raise FloorError(f"Invalid {label}: must not be empty or whitespace-only")
    return cleaned


def require_valid_path_arg(value: str, label: str, exit_code: int = 1) -> str:
    """Validate a path string without stripping meaningful leading/trailing spaces."""
    if not isinstance(value, str) or "\x00" in value or not value.strip():
        raise FloorError(f"Invalid {label}: must be a non-blank path", exit_code=exit_code)
    return value


def resolve_base_dir(cli_dir: str | None) -> Path:
    if cli_dir is not None:
        raw = require_valid_path_arg(cli_dir, "workspace directory (--dir)", exit_code=2)
        source = "--dir"
    elif "CONGRESS_DIR" in os.environ:
        raw = require_valid_path_arg(os.environ["CONGRESS_DIR"], "workspace directory (CONGRESS_DIR)", exit_code=2)
        source = "CONGRESS_DIR"
    else:
        raw = ".congress"
        source = "default"

    try:
        return Path(raw).expanduser().resolve()
    except (OSError, RuntimeError, ValueError) as exc:
        raise FloorError(f"Invalid workspace directory '{raw}' ({source}): {exc}", exit_code=2) from exc


def paths_for(base_dir: Path) -> tuple[Path, Path, Path, Path, Path]:
    return (
        base_dir / "FLOOR_TRANSCRIPT.md",
        base_dir / "floor_messages.jsonl",
        base_dir / ".floor.lock",
        base_dir / "floor_speeches",
        base_dir / ".floor_meta.json",
    )


@contextmanager
def floor_lock(lock_file: Path, exclusive: bool, create_if_missing: bool = True) -> Iterator[None]:
    if fcntl is None:
        raise FloorError(
            "POSIX fcntl file locking is unavailable on this platform; refusing lockless floor access.",
            exit_code=2,
        )
    try:
        if create_if_missing:
            lock_file.parent.mkdir(parents=True, exist_ok=True)
            fh = open(lock_file, "a+", encoding="utf-8")
        else:
            fh = open(lock_file, "r", encoding="utf-8")
    except OSError as exc:
        raise FloorError(f"Cannot open floor lock '{lock_file}': {exc}", exit_code=2) from exc

    with fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        try:
            yield
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def stage_bytes_file(target: Path, content: bytes) -> Path:
    """Write bytes to a sibling temp file, fsync, and return the temp path."""
    fd = -1
    tmp_path: Path | None = None
    try:
        fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.tmp.", dir=str(target.parent))
        tmp_path = Path(tmp_name)
        with os.fdopen(fd, "wb") as fh:
            fd = -1
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        return tmp_path
    except OSError as exc:
        if fd != -1:
            try:
                os.close(fd)
            except OSError:
                pass
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)
        raise FloorError(f"Failed staging '{target}': {exc}", exit_code=1) from exc


def stage_text_file(target: Path, content: str) -> Path:
    return stage_bytes_file(target, content.encode("utf-8"))


def fsync_dir(directory: Path) -> None:
    try:
        dfd = os.open(str(directory), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(dfd)
    except OSError:
        pass
    finally:
        os.close(dfd)


def safe_read_bytes(path: Path) -> bytes | None:
    try:
        if path.is_file():
            return path.read_bytes()
    except OSError:
        pass
    return None


def safe_speaker_slug(speaker: str) -> str:
    slug = "".join(c if c.isalnum() or c in "-_" else "_" for c in speaker)[:40]
    return slug or "speaker"


def speech_filename_for(record: dict[str, Any]) -> str:
    return f"msg_{int(record['id']):03d}_{safe_speaker_slug(str(record['speaker']))}.md"


def format_transcript_header(title: str, topic: str | None) -> str:
    lines = [f"# {title}", ""]
    if topic:
        lines.append(f"> **Topic:** {topic}")
    lines.append(
        "> This transcript is derived atomically from `floor_messages.jsonl` via `floor_cli.py`."
    )
    lines.append("")
    return "\n".join(lines) + "\n"


def format_entry(record: dict[str, Any]) -> str:
    model_tag = f" | `{record['model']}`" if record.get("model") else ""
    return (
        f"---\n\n"
        f"### [Floor #{int(record['id']):03d} | {record['time']} | Session {record['session']}{model_tag}] "
        f"**{record['speaker']}** -> *{record['to']}* (`{record['kind']}`)\n"
        f"**Topic:** {record['topic']}\n\n"
        f"{record['body']}\n\n"
    )


def format_full_transcript(title: str, topic: str | None, rows: list[dict[str, Any]]) -> str:
    return format_transcript_header(title, topic) + "".join(format_entry(r) for r in rows)


def format_meta_payload(title: str, topic: str | None) -> str:
    return json.dumps({"title": title, "topic": topic}, ensure_ascii=False, indent=2) + "\n"


def load_meta_unlocked(meta_file: Path, transcript: Path) -> tuple[str, str | None]:
    if meta_file.is_file():
        try:
            data = json.loads(meta_file.read_text(encoding="utf-8"))
            if (
                isinstance(data, dict)
                and isinstance(data.get("title"), str)
                and data["title"].strip()
                and not has_lone_surrogate(data["title"])
            ):
                topic = data.get("topic")
                clean_topic = (
                    topic.strip()
                    if isinstance(topic, str) and topic.strip() and not has_lone_surrogate(topic)
                    else None
                )
                return data["title"].strip(), clean_topic
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            pass

    if transcript.is_file():
        try:
            lines = transcript.read_text(encoding="utf-8").splitlines()
            title = DEFAULT_TITLE
            topic = None
            for line in lines[:8]:
                if line.startswith("# "):
                    title = line[2:].strip() or DEFAULT_TITLE
                elif line.startswith("> **Topic:** "):
                    topic = line[len("> **Topic:** ") :].strip() or None
            return title, topic
        except (OSError, UnicodeDecodeError):
            pass
    return DEFAULT_TITLE, None


def load_rows_unlocked(jsonl_log: Path) -> list[dict[str, Any]]:
    if not jsonl_log.exists():
        return []
    rows: list[dict[str, Any]] = []
    try:
        with open(jsonl_log, "r", encoding="utf-8") as jf:
            for lineno, raw in enumerate(jf, start=1):
                line = raw.strip()
                if not line:
                    continue

                def strict_object_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
                    obj: dict[str, Any] = {}
                    for k, v in pairs:
                        if has_lone_surrogate(k) or value_has_lone_surrogate(v):
                            raise FloorError(
                                f"Invalid JSONL record on line {lineno} of {jsonl_log}: contains lone UTF-16 surrogate code point"
                            )
                        if k in obj:
                            raise FloorError(
                                f"Invalid JSONL record on line {lineno} of {jsonl_log}: duplicate JSON key {k!r}"
                            )
                        obj[k] = v
                    return obj

                try:
                    parsed = json.loads(line, object_pairs_hook=strict_object_pairs)
                except json.JSONDecodeError as exc:
                    raise FloorError(f"Invalid JSON on line {lineno} of {jsonl_log}: {exc}") from exc
                if not isinstance(parsed, dict):
                    raise FloorError(
                        f"Invalid JSONL record on line {lineno} of {jsonl_log}: expected JSON object, got {type(parsed).__name__}"
                    )
                if value_has_lone_surrogate(parsed):
                    raise FloorError(
                        f"Invalid JSONL record on line {lineno} of {jsonl_log}: contains lone UTF-16 surrogate code point"
                    )
                rows.append(parsed)
    except (OSError, UnicodeDecodeError) as exc:
        raise FloorError(f"Cannot read '{jsonl_log}': {exc}") from exc
    return rows


def validate_row_schema(record: dict[str, Any], expected_id: int) -> list[str]:
    errs: list[str] = []
    rid = record.get("id")
    if type(rid) is not int or rid != expected_id:
        errs.append(f"Expected integer id {expected_id}, found {rid!r} ({type(rid).__name__})")
    for req in ("time", "session", "speaker", "to", "kind", "topic", "body"):
        val = record.get(req)
        if not isinstance(val, str) or not val.strip():
            errs.append(f"Message #{rid}: missing or empty string field '{req}'")
        elif has_lone_surrogate(val):
            errs.append(f"Message #{rid}: field '{req}' contains invalid UTF-8 surrogate code point")
    kind = record.get("kind")
    if isinstance(kind, str) and kind not in KINDS:
        errs.append(f"Message #{rid}: invalid kind {kind!r}")
    if "model" in record and (
        not isinstance(record["model"], str)
        or not record["model"].strip()
        or has_lone_surrogate(record["model"])
    ):
        errs.append(f"Message #{rid}: invalid 'model' field")
    if "post_id" in record and (
        not isinstance(record["post_id"], str)
        or not record["post_id"].strip()
        or has_lone_surrogate(record["post_id"])
    ):
        errs.append(f"Message #{rid}: invalid 'post_id' field")
    if "timestamp" in record and (
        not isinstance(record["timestamp"], str)
        or not record["timestamp"].strip()
        or has_lone_surrogate(record["timestamp"])
    ):
        errs.append(f"Message #{rid}: invalid 'timestamp' field")
    if value_has_lone_surrogate(record):
        errs.append(f"Message #{rid}: contains lone UTF-16 surrogate code point")
    return errs


def create_rollback_backup(dst: Path) -> tuple[bool, Path | None, bytes | None]:
    """Capture an existing target before replacing it.

    Uses a sibling hardlink first (preserving unreadable files without read permission),
    falling back to an in-memory byte copy. Fails closed if an existing non-file or
    unbackupable file cannot be safely preserved.
    """
    if not dst.exists() and not dst.is_symlink():
        return False, None, None
    if dst.is_dir():
        raise FloorError(f"Cannot replace directory '{dst}' with a file", exit_code=1)

    backup_name = f".{dst.name}.bak.{os.getpid()}.{id(dst)}"
    backup_path = dst.parent / backup_name
    counter = 0
    while backup_path.exists():
        counter += 1
        backup_path = dst.parent / f"{backup_name}.{counter}"

    try:
        os.link(dst, backup_path)
        return True, backup_path, None
    except OSError:
        try:
            return True, None, dst.read_bytes()
        except OSError as exc:
            raise FloorError(
                f"Cannot safely back up existing '{dst}' before replacement: {exc}",
                exit_code=1,
            ) from exc


def commit_staged_swaps(staged: list[tuple[Path, Path]]) -> None:
    """Commit (tmp_path, dst_path) pairs with full rollback on any failure."""
    backups: dict[Path, tuple[bool, Path | None, bytes | None]] = {}
    applied: list[Path] = []
    try:
        # Pre-validate and capture backups for every target BEFORE mutating any destination.
        for _, dst in staged:
            backups[dst] = create_rollback_backup(dst)

        for idx, (tmp_path, dst_path) in enumerate(staged):
            try:
                os.replace(tmp_path, dst_path)
            except OSError as exc:
                raise FloorError(f"Failed replacing '{dst_path}': {exc}", exit_code=1) from exc
            staged[idx] = (Path(), dst_path)  # mark tmp consumed
            applied.append(dst_path)
    except Exception:
        for dst_path in reversed(applied):
            existed, bak_path, old_bytes = backups[dst_path]
            if not existed:
                try:
                    dst_path.unlink(missing_ok=True)
                except OSError:
                    pass
            elif bak_path is not None and bak_path.exists():
                try:
                    os.replace(bak_path, dst_path)
                except OSError:
                    pass
            elif old_bytes is not None:
                try:
                    rb_tmp = stage_bytes_file(dst_path, old_bytes)
                    os.replace(rb_tmp, dst_path)
                except (OSError, FloorError):
                    pass
        raise
    finally:
        for _, bak_path, _ in backups.values():
            if bak_path is not None:
                try:
                    bak_path.unlink(missing_ok=True)
                except OSError:
                    pass
        for tmp_path, _ in staged:
            if tmp_path != Path():
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass


def sync_derived_unlocked(
    base_dir: Path,
    rows: list[dict[str, Any]],
    title: str,
    topic: str | None,
    prune_extra_speeches: bool = False,
) -> None:
    """Atomically derive FLOOR_TRANSCRIPT.md, .floor_meta.json, and floor_speeches/."""
    transcript, _, _, speeches_dir, meta_file = paths_for(base_dir)
    try:
        base_dir.mkdir(parents=True, exist_ok=True)
        speeches_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise FloorError(f"Cannot prepare Congress directories at '{base_dir}': {exc}") from exc

    staged: list[tuple[Path, Path]] = []
    try:
        meta_bytes = format_meta_payload(title, topic).encode("utf-8")
        if safe_read_bytes(meta_file) != meta_bytes:
            staged.append((stage_bytes_file(meta_file, meta_bytes), meta_file))

        expected_speech_names: set[str] = set()
        for record in rows:
            entry_bytes = format_entry(record).encode("utf-8")
            fname = speech_filename_for(record)
            expected_speech_names.add(fname)
            target_speech = speeches_dir / fname
            if safe_read_bytes(target_speech) != entry_bytes:
                staged.append((stage_bytes_file(target_speech, entry_bytes), target_speech))

        transcript_bytes = format_full_transcript(title, topic, rows).encode("utf-8")
        if safe_read_bytes(transcript) != transcript_bytes:
            staged.append((stage_bytes_file(transcript, transcript_bytes), transcript))

        if staged:
            commit_staged_swaps(staged)
            staged = []

        if prune_extra_speeches:
            for existing in speeches_dir.iterdir():
                if existing.is_file() and not existing.name.startswith(".") and existing.name not in expected_speech_names:
                    existing.unlink(missing_ok=True)

        fsync_dir(speeches_dir)
        fsync_dir(base_dir)
    except Exception:
        for tmp_path, _ in staged:
            if tmp_path != Path():
                tmp_path.unlink(missing_ok=True)
        raise


def ensure_initialized_unlocked(
    base_dir: Path,
    title: str = DEFAULT_TITLE,
    topic: str | None = None,
    force: bool = False,
) -> None:
    transcript, jsonl_log, _, speeches_dir, meta_file = paths_for(base_dir)
    try:
        base_dir.mkdir(parents=True, exist_ok=True)
        speeches_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise FloorError(f"Cannot initialize Congress directories at '{base_dir}': {exc}") from exc

    if force:
        # Verify speeches_dir is BOTH listable and writable BEFORE mutating any committed file
        # so an unlistable/unwritable speeches directory never erases existing committed rows.
        try:
            stale_speeches = [
                existing
                for existing in speeches_dir.iterdir()
                if existing.is_file() and not existing.name.startswith(".")
            ]
        except OSError as exc:
            raise FloorError(f"Cannot list '{speeches_dir}' for reset: {exc}", exit_code=1) from exc
        probe_tmp = stage_bytes_file(speeches_dir / ".reset_probe", b"")
        probe_tmp.unlink(missing_ok=True)
        staged: list[tuple[Path, Path]] = []
        try:
            staged.append((stage_text_file(transcript, format_full_transcript(title, topic, [])), transcript))
            staged.append((stage_text_file(meta_file, format_meta_payload(title, topic)), meta_file))
            staged.append((stage_text_file(jsonl_log, ""), jsonl_log))
            commit_staged_swaps(staged)
            staged = []
        except Exception:
            for tmp_path, _ in staged:
                if tmp_path != Path():
                    tmp_path.unlink(missing_ok=True)
            raise

        for existing in stale_speeches:
            existing.unlink(missing_ok=True)
        fsync_dir(speeches_dir)
        fsync_dir(base_dir)
        return

    if not jsonl_log.exists():
        staged_init: list[tuple[Path, Path]] = []
        try:
            staged_init.append((stage_text_file(transcript, format_full_transcript(title, topic, [])), transcript))
            staged_init.append((stage_text_file(meta_file, format_meta_payload(title, topic)), meta_file))
            staged_init.append((stage_text_file(jsonl_log, ""), jsonl_log))
            commit_staged_swaps(staged_init)
            staged_init = []
            fsync_dir(base_dir)
        except Exception:
            for tmp_path, _ in staged_init:
                if tmp_path != Path():
                    tmp_path.unlink(missing_ok=True)
            raise
    elif not transcript.exists() or not meta_file.exists():
        existing_title, existing_topic = load_meta_unlocked(meta_file, transcript)
        rows = load_rows_unlocked(jsonl_log)
        sync_derived_unlocked(
            base_dir,
            rows,
            title=title if not meta_file.exists() else existing_title,
            topic=topic if (not meta_file.exists() and topic is not None) else existing_topic,
            prune_extra_speeches=False,
        )


def cmd_init(args: argparse.Namespace) -> None:
    title = require_nonempty_text(args.title, "--title")
    topic = require_nonempty_text(args.topic, "--topic") if args.topic is not None else None
    base_dir = resolve_base_dir(args.dir)
    _, _, lock_file, _, _ = paths_for(base_dir)

    with floor_lock(lock_file, exclusive=True, create_if_missing=True):
        ensure_initialized_unlocked(base_dir, title=title, topic=topic, force=args.force)
    print(f"Initialized Congress floor at {base_dir}")


def cmd_rebuild(args: argparse.Namespace) -> None:
    base_dir = resolve_base_dir(args.dir)
    transcript, jsonl_log, lock_file, _, meta_file = paths_for(base_dir)
    if not base_dir.exists() or not jsonl_log.exists():
        raise FloorError(f"Congress floor is not initialized at {base_dir} (missing floor_messages.jsonl)")

    with floor_lock(lock_file, exclusive=True, create_if_missing=True):
        rows = load_rows_unlocked(jsonl_log)
        errors: list[str] = []
        for idx, row in enumerate(rows, start=1):
            errors.extend(validate_row_schema(row, idx))
        if errors:
            raise FloorError("Cannot rebuild from invalid floor_messages.jsonl:\n  - " + "\n  - ".join(errors))
        title, topic = load_meta_unlocked(meta_file, transcript)
        sync_derived_unlocked(base_dir, rows, title=title, topic=topic, prune_extra_speeches=True)
    print(f"Rebuilt transcript and {len(rows)} speech backup(s) at {base_dir}")


def cmd_post(args: argparse.Namespace) -> None:
    session = require_nonempty_text(args.session, "--session")
    speaker = require_nonempty_text(args.speaker, "--speaker")
    to = require_nonempty_text(args.to, "--to")
    topic = require_nonempty_text(args.topic, "--topic")
    model = require_nonempty_text(args.model, "--model") if args.model is not None else None
    post_id = require_nonempty_text(args.post_id, "--post-id") if args.post_id is not None else None

    if args.file is not None:
        file_arg = require_valid_path_arg(args.file, "--file")
        try:
            raw_body = Path(file_arg).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            raise FloorError(f"Cannot read --file '{file_arg}': {exc}") from exc
    elif args.message is not None:
        raw_body = args.message
    else:
        raw_body = sys.stdin.read()
    body = require_nonempty_text(raw_body, "message body")

    base_dir = resolve_base_dir(args.dir)
    transcript, jsonl_log, lock_file, speeches_dir, meta_file = paths_for(base_dir)

    with floor_lock(lock_file, exclusive=True, create_if_missing=True):
        ensure_initialized_unlocked(base_dir)
        rows = load_rows_unlocked(jsonl_log)
        title, floor_topic = load_meta_unlocked(meta_file, transcript)

        # Idempotent retry check before staging any new record.
        if post_id is not None:
            for existing in rows:
                if existing.get("post_id") == post_id:
                    same_payload = (
                        existing.get("session") == session
                        and existing.get("speaker") == speaker
                        and existing.get("to") == to
                        and existing.get("kind") == args.kind
                        and existing.get("topic") == topic
                        and existing.get("body") == body
                        and existing.get("model") == model
                    )
                    if not same_payload:
                        raise FloorError(
                            f"Conflicting content for existing --post-id '{post_id}' (already committed as Floor #{int(existing['id']):03d})"
                        )
                    # Heal derived artifacts and prune any stale/orphan backups.
                    sync_derived_unlocked(
                        base_dir,
                        rows,
                        title=title,
                        topic=floor_topic,
                        prune_extra_speeches=True,
                    )
                    print(
                        f"Already posted Floor #{int(existing['id']):03d} by {existing['speaker']} "
                        f"at {existing['time']} (idempotent --post-id={post_id})"
                    )
                    return

        msg_num = len(rows) + 1
        now_dt = datetime.datetime.now().astimezone()
        now_hms = now_dt.strftime("%H:%M:%S")
        now_iso = now_dt.isoformat(timespec="seconds")

        record: dict[str, Any] = {
            "id": msg_num,
            "time": now_hms,
            "timestamp": now_iso,
            "session": session,
            "speaker": speaker,
            "to": to,
            "kind": args.kind,
            "topic": topic,
            "body": body,
        }
        if model is not None:
            record["model"] = model
        if post_id is not None:
            record["post_id"] = post_id

        updated_rows = [*rows, record]
        jsonl_content = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in updated_rows)
        entry = format_entry(record)
        speech_path = speeches_dir / speech_filename_for(record)
        transcript_content = format_full_transcript(title, floor_topic, updated_rows)

        # Stage all three files FIRST, then swap derived speech & transcript BEFORE
        # swapping authoritative floor_messages.jsonl (with full rollback on any failure)
        # so a blocked speech or transcript swap NEVER commits a row to JSONL.
        staged: list[tuple[Path, Path]] = []
        try:
            staged.append((stage_text_file(speech_path, entry), speech_path))
            staged.append((stage_text_file(transcript, transcript_content), transcript))
            staged.append((stage_text_file(jsonl_log, jsonl_content), jsonl_log))
            commit_staged_swaps(staged)
            staged = []
            fsync_dir(speeches_dir)
            fsync_dir(base_dir)
        except Exception:
            for tmp_path, _ in staged:
                if tmp_path != Path():
                    tmp_path.unlink(missing_ok=True)
            raise

        print(f"Posted Floor #{msg_num:03d} by {speaker} at {now_hms}")


def cmd_read(args: argparse.Namespace) -> None:
    if args.tail is not None and args.tail < 0:
        raise FloorError("--tail must be >= 0")
    if args.max_chars is not None and args.max_chars <= 0:
        raise FloorError("--max-chars must be > 0")

    base_dir = resolve_base_dir(args.dir)
    _, jsonl_log, lock_file, _, _ = paths_for(base_dir)

    if not base_dir.exists() or not jsonl_log.exists():
        rows: list[dict[str, Any]] = []
    elif not lock_file.exists():
        raise FloorError(f"Congress floor lock missing at '{lock_file}'; run init or rebuild first")
    else:
        with floor_lock(lock_file, exclusive=False, create_if_missing=False):
            rows = load_rows_unlocked(jsonl_log)

    if not rows:
        if args.json:
            print("[]")
        else:
            print("(Floor transcript is currently empty.)")
        return

    if args.session is not None:
        rows = [r for r in rows if str(r.get("session")) == str(args.session)]
    if args.kind is not None:
        rows = [r for r in rows if str(r.get("kind", "")).upper() == args.kind.upper()]
    if args.speaker is not None:
        needle = args.speaker.lower()
        rows = [r for r in rows if needle in str(r.get("speaker", "")).lower()]
    if args.mention is not None:
        needle = args.mention.lower()
        rows = [
            r
            for r in rows
            if needle in str(r.get("to", "")).lower()
            or needle in str(r.get("body", "")).lower()
            or needle in str(r.get("speaker", "")).lower()
        ]
    if args.since_id is not None:
        rows = [r for r in rows if type(r.get("id")) is int and r["id"] > args.since_id]
    if args.tail is not None and args.tail > 0:
        rows = rows[-args.tail :]

    if args.json:
        print(safe_stdout_text(json.dumps(rows, ensure_ascii=False, indent=2)))
        return

    if not rows:
        print("(No matching floor messages yet.)")
        return

    for r in rows:
        model_tag = f" | {r['model']}" if r.get("model") else ""
        rid = r.get("id")
        rid_str = f"{rid:03d}" if type(rid) is int else str(rid)
        print(
            safe_stdout_text(
                f"=== [Floor #{rid_str} | {r.get('time', '')} | Session {r.get('session', '')}{model_tag}] "
                f"{r.get('speaker', '')} -> {r.get('to', '')} ({r.get('kind', '')}) | {r.get('topic', '')} ==="
            )
        )
        body = str(r.get("body", ""))
        if args.max_chars and len(body) > args.max_chars:
            body = body[: args.max_chars].rstrip() + f"\n... [truncated {len(body) - args.max_chars} chars]"
        print(safe_stdout_text(body))
        print()


def cmd_stats(args: argparse.Namespace) -> None:
    base_dir = resolve_base_dir(args.dir)
    transcript, jsonl_log, lock_file, speeches_dir, meta_file = paths_for(base_dir)

    errors: list[str] = []
    rows: list[dict[str, Any]] = []

    if not base_dir.exists():
        errors.append(f"Floor directory does not exist: {base_dir}")
    elif not lock_file.exists():
        errors.append(f"Congress floor is not cleanly initialized at {base_dir} (missing {lock_file.name})")
    else:
        try:
            with floor_lock(lock_file, exclusive=False, create_if_missing=False):
                if not jsonl_log.is_file():
                    errors.append(f"Missing authoritative log: {jsonl_log.name}")
                else:
                    try:
                        rows = load_rows_unlocked(jsonl_log)
                    except FloorError as exc:
                        errors.append(str(exc))

                if not transcript.is_file():
                    errors.append(f"Missing transcript: {transcript.name}")
                    transcript_bytes: bytes | None = None
                else:
                    try:
                        transcript_bytes = transcript.read_bytes()
                        if not transcript_bytes.strip():
                            errors.append(f"Empty transcript: {transcript.name}")
                    except OSError as exc:
                        errors.append(f"Cannot read transcript: {exc}")
                        transcript_bytes = None

                seen_post_ids: set[str] = set()
                expected_speeches: dict[int, tuple[str, bytes]] = {}
                all_rows_valid = True
                for idx, r in enumerate(rows, start=1):
                    row_errs = validate_row_schema(r, idx)
                    if row_errs:
                        all_rows_valid = False
                        errors.extend(row_errs)
                    pid = r.get("post_id")
                    if isinstance(pid, str) and pid.strip():
                        if pid in seen_post_ids:
                            errors.append(f"Duplicate post_id {pid!r} at message #{idx}")
                        seen_post_ids.add(pid)
                    if not row_errs:
                        expected_speeches[idx] = (
                            speech_filename_for(r),
                            format_entry(r).encode("utf-8"),
                        )

                # Verify FLOOR_TRANSCRIPT.md matches the exact derived transcript from authoritative JSONL.
                if transcript_bytes is not None and all_rows_valid:
                    title, topic = load_meta_unlocked(meta_file, transcript)
                    expected_transcript_bytes = format_full_transcript(title, topic, rows).encode("utf-8")
                    if transcript_bytes != expected_transcript_bytes:
                        errors.append(
                            f"Transcript '{transcript.name}' does not match derived content from '{jsonl_log.name}' (run rebuild)"
                        )

                if not speeches_dir.is_dir():
                    errors.append(f"Missing speech backups directory: {speeches_dir.name}")
                else:
                    try:
                        actual_entries = sorted(
                            p for p in speeches_dir.iterdir() if not p.name.startswith(".")
                        )
                    except OSError as exc:
                        errors.append(f"Cannot list '{speeches_dir.name}': {exc}")
                        actual_entries = []

                    actual_by_id: dict[int, list[Path]] = collections.defaultdict(list)
                    for p in actual_entries:
                        if not p.is_file():
                            errors.append(f"Non-file entry in {speeches_dir.name}: {p.name}")
                            continue
                        m = SPEECH_FILE_RE.match(p.name)
                        if not m:
                            errors.append(f"Unexpected file in {speeches_dir.name}: {p.name}")
                            continue
                        actual_by_id[int(m.group(1))].append(p)

                    for mid, (fname, expected_bytes) in expected_speeches.items():
                        matches = actual_by_id.get(mid, [])
                        if not matches:
                            errors.append(f"Missing speech backup for Floor #{mid:03d} (expected {fname})")
                        elif len(matches) > 1:
                            errors.append(
                                f"Duplicate speech backups for Floor #{mid:03d}: {', '.join(m.name for m in matches)}"
                            )
                        elif matches[0].name != fname:
                            errors.append(
                                f"Speech backup filename mismatch for Floor #{mid:03d}: found {matches[0].name}, expected {fname}"
                            )
                        else:
                            actual_bytes = safe_read_bytes(matches[0])
                            if actual_bytes is None:
                                errors.append(f"Cannot read speech backup for Floor #{mid:03d}: {matches[0].name}")
                            elif actual_bytes != expected_bytes:
                                errors.append(
                                    f"Speech backup content mismatch for Floor #{mid:03d}: {matches[0].name} does not match authoritative JSONL"
                                )

                    for mid, plist in sorted(actual_by_id.items()):
                        if mid not in expected_speeches:
                            errors.append(
                                f"Orphan speech backup for nonexistent Floor #{mid:03d}: {', '.join(p.name for p in plist)}"
                            )
        except FloorError as exc:
            errors.append(str(exc))

    by_session = collections.Counter(safe_stdout_text(str(r.get("session"))) for r in rows)
    by_kind = collections.Counter(safe_stdout_text(str(r.get("kind"))) for r in rows)
    by_model = collections.Counter(safe_stdout_text(str(r.get("model", "unspecified"))) for r in rows)
    by_speaker = collections.Counter(safe_stdout_text(str(r.get("speaker"))) for r in rows)
    clean_errors = [safe_stdout_text(err) for err in errors]

    summary = {
        "dir": str(base_dir),
        "total_messages": len(rows),
        "unique_speakers": len(by_speaker),
        "by_session": dict(sorted(by_session.items())),
        "by_kind": dict(sorted(by_kind.items())),
        "by_model": dict(sorted(by_model.items())),
        "integrity_ok": len(clean_errors) == 0,
        "integrity_errors": clean_errors,
    }

    if args.json:
        print(safe_stdout_text(json.dumps(summary, ensure_ascii=False, indent=2)))
    else:
        print(f"Congress floor: {base_dir}")
        print(f"Total messages: {len(rows)} | Unique speakers: {len(by_speaker)}")
        if by_session:
            print("By session:", ", ".join(f"{k}={v}" for k, v in sorted(by_session.items())))
        if by_kind:
            print("By kind:", ", ".join(f"{k}={v}" for k, v in sorted(by_kind.items())))
        if by_model:
            print("By model:", ", ".join(f"{k}={v}" for k, v in sorted(by_model.items())))
        if clean_errors:
            print("INTEGRITY ERRORS:", file=sys.stderr)
            for err in clean_errors:
                print(f"  - {err}", file=sys.stderr)
        else:
            print("Integrity: OK (contiguous IDs, valid schema, transcript and speech backups match)")

    if clean_errors:
        sys.exit(1)


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--dir",
        dest="sub_dir",
        default=None,
        help="Congress workspace directory (default: $CONGRESS_DIR or ./.congress)",
    )

    parser = argparse.ArgumentParser(description="Atomic Congressional Floor Discussion CLI")
    parser.add_argument(
        "--dir",
        dest="top_dir",
        default=None,
        help="Congress workspace directory (default: $CONGRESS_DIR or ./.congress)",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init", parents=[common], help="Initialize a Congress floor directory")
    p_init.add_argument("--title", default=DEFAULT_TITLE, help="Transcript heading")
    p_init.add_argument("--topic", default=None, help="Short problem/topic summary")
    p_init.add_argument("--force", action="store_true", help="Reset log, transcript, and speech backups")
    p_init.set_defaults(func=cmd_init)

    p_post = sub.add_parser("post", parents=[common], help="Atomically post a message to the floor")
    p_post.add_argument("--session", default="1", help="Session number or label")
    p_post.add_argument("--speaker", required=True, help="Speaker name and role")
    p_post.add_argument("--to", default="ALL", help="Recipient(s) or ALL")
    p_post.add_argument("--kind", default="SPEECH", choices=KINDS, help="Message category")
    p_post.add_argument("--topic", required=True, help="Concise topic line")
    p_post.add_argument("--model", default=None, help="Optional model provenance label")
    p_post.add_argument("--post-id", default=None, help="Stable idempotency key for safe retries")
    p_post.add_argument("--message", default=None, help="Inline message body")
    p_post.add_argument("--file", default=None, help="Read message body from file")
    p_post.set_defaults(func=cmd_post)

    p_read = sub.add_parser("read", parents=[common], help="Read messages from the floor")
    p_read.add_argument("--tail", type=int, default=30, help="Last N matching messages (0 for all)")
    p_read.add_argument("--session", default=None, help="Filter by session")
    p_read.add_argument("--kind", default=None, choices=KINDS, help="Filter by message kind")
    p_read.add_argument("--speaker", default=None, help="Filter by speaker substring")
    p_read.add_argument("--mention", default=None, help="Filter by recipient/speaker/body substring")
    p_read.add_argument("--since-id", type=int, default=None, help="Only messages with id > N")
    p_read.add_argument("--max-chars", type=int, default=None, help="Truncate each message body at N chars")
    p_read.add_argument("--json", action="store_true", help="Output JSON array")
    p_read.set_defaults(func=cmd_read)

    p_stats = sub.add_parser("stats", parents=[common], help="Verify integrity from one locked snapshot")
    p_stats.add_argument("--json", action="store_true", help="Output JSON summary")
    p_stats.set_defaults(func=cmd_stats)

    p_rebuild = sub.add_parser("rebuild", parents=[common], help="Regenerate transcript and speeches from JSONL")
    p_rebuild.set_defaults(func=cmd_rebuild)

    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    args.dir = args.sub_dir if args.sub_dir is not None else args.top_dir
    try:
        args.func(args)
    except FloorError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(exc.exit_code)


if __name__ == "__main__":
    main()
