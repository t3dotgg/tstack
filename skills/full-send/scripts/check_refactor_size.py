#!/usr/bin/env python3
"""Enforce net-negative production line count on refactor/ PRs.

Counts lines across all non-test `.ts` files under `skills/full-send/driver/`
on `--base` and `--head`, prints both counts, and exits non-zero unless
`head < base` (or the PR body contains an exact line
`size-increase-approved-by: coordinator`).

Temporary guard for the 10-step driver refactor; remove after Step 9.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys


DRIVER_DIR = "skills/full-send/driver"
OVERRIDE_LINE = "size-increase-approved-by: coordinator"


def git(*args: str) -> bytes:
    proc = subprocess.run(["git", *args], capture_output=True, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise SystemExit(f"refactor-size: git {' '.join(args)} failed: {err}")
    return proc.stdout


def count_prod_lines(commit: str) -> tuple[str, int, int]:
    sha = git("rev-parse", "--verify", f"{commit}^{{commit}}").decode("utf-8").strip()
    raw_list = git("ls-tree", "-r", "--name-only", sha, "--", DRIVER_DIR).decode("utf-8")
    files = [
        path
        for path in raw_list.splitlines()
        if path.endswith(".ts") and not path.endswith(".test.ts")
    ]
    total = 0
    for path in files:
        blob = git("show", f"{sha}:{path}")
        if blob:
            total += blob.count(b"\n") + (0 if blob.endswith(b"\n") else 1)
    return sha, total, len(files)


def has_coordinator_override(pr_body: str) -> bool:
    return any(line.strip() == OVERRIDE_LINE for line in pr_body.splitlines())


def main() -> int:
    parser = argparse.ArgumentParser(description="Check refactor PR production line count delta.")
    parser.add_argument("--base", required=True, help="Base commit/ref")
    parser.add_argument("--head", default="HEAD", help="Head commit/ref (default: HEAD)")
    parser.add_argument("--pr-body-file", help="Path to file containing PR body (else reads PR_BODY env)")
    args = parser.parse_args()

    base_tip = git("rev-parse", "--verify", f"{args.base}^{{commit}}").decode("utf-8").strip()
    head_tip = git("rev-parse", "--verify", f"{args.head}^{{commit}}").decode("utf-8").strip()
    merge_base = git("merge-base", base_tip, head_tip).decode("utf-8").strip()

    base_sha, base_lines, base_files = count_prod_lines(merge_base)
    head_sha, head_lines, head_files = count_prod_lines(head_tip)
    delta = head_lines - base_lines
    sign = "+" if delta > 0 else ""

    print(f"refactor-size: base ({base_sha[:12]}): {base_lines} lines across {base_files} non-test .ts files")
    print(f"refactor-size: head ({head_sha[:12]}): {head_lines} lines across {head_files} non-test .ts files (delta: {sign}{delta})")

    if head_lines < base_lines:
        print("refactor-size: PASS (net-negative production line count)")
        return 0

    pr_body = ""
    if args.pr_body_file:
        with open(args.pr_body_file, "r", encoding="utf-8") as fh:
            pr_body = fh.read()
    else:
        pr_body = os.environ.get("PR_BODY", "")

    if has_coordinator_override(pr_body):
        print(f"refactor-size: PASS (override present: {OVERRIDE_LINE})")
        return 0

    print(
        f"refactor-size: FAIL — head ({head_lines}) is not lower than base ({base_lines}); "
        f"only '{OVERRIDE_LINE}' in the PR body overrides this check.",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
