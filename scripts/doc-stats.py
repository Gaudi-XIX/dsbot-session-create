"""Regenerate the build/test stats lines in README.md and CHANGELOG.md.

Runs `bun run build` and `bun test`, parses the readings, and rewrites the
stats lines in place. `--check` compares without writing and exits 1 on drift.
Resolve bun from PATH or the BUN environment variable.
"""

import argparse
import hashlib
import os
import re
import shutil
import subprocess
import sys
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
README = os.path.join(ROOT, "README.md")
CHANGELOG = os.path.join(ROOT, "CHANGELOG.md")
CURRENT_ENTRY = "## 0.12.0"


def run(cmd):
    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        sys.exit(
            "command failed (exit %d): %s\n%s\n%s"
            % (proc.returncode, " ".join(cmd), proc.stdout, proc.stderr)
        )
    return proc.stdout, proc.stderr


def grab(pattern, text, label):
    match = re.search(pattern, text, re.M)
    if not match:
        sys.exit("cannot parse %s from command output" % label)
    return match.groups()


def collect():
    bun = shutil.which(os.environ.get("BUN", "bun"))
    if not bun:
        sys.exit("bun not found on PATH; set BUN=<path-to-bun>")

    run([bun, "run", "build"])
    _, test_err = run([bun, "test"])
    bun_version, _ = run([bun, "--version"])
    bun_version = bun_version.strip()

    (passed,) = grab(r"^\s*(\d+) pass$", test_err, "pass count")
    (failed,) = grab(r"^\s*(\d+) fail$", test_err, "fail count")
    (expects,) = grab(r"^\s*(\d+) expect\(\) calls$", test_err, "expect count")
    (tests, files) = grab(r"Ran (\d+) tests across (\d+) files", test_err, "file count")

    blob = open(os.path.join(ROOT, "index.js"), "rb").read()
    return {
        "date": date.today().isoformat(),
        "bun": bun_version,
        "pass": passed,
        "fail": failed,
        "expect": expects,
        "tests": tests,
        "files": files,
        "bytes": f"{len(blob):,}",
        "kb": f"{len(blob) / 1024:.2f}",
        "sha": hashlib.sha256(blob).hexdigest(),
        "needs_user": str(blob.count(b"[NEEDS USER]")),
        "set_interval": str(blob.count(b"setInterval(")),
    }


README_RULES = [
    (
        r"^\*\*已验证（[^）]*实测[^）]*）\*\*$",
        "**已验证（{date} 实测，由 scripts/doc-stats.py 生成）**",
    ),
    (
        r"^- `bun run build` 之后 `git status` 只见预期改动：`index.js` 与 `src/` 同步（\d+(?:,\d+)* B / sha256 [0-9a-f]{64}）。$",
        "- `bun run build` 之后 `git status` 只见预期改动：`index.js` 与 `src/` 同步（{bytes} B / sha256 {sha}）。",
    ),
    (
        r"^- `bun test`：\d+ pass / \d+ fail / \d+ 次断言，\d+ 个文件（bun [\d.]+）。",
        "- `bun test`：{pass} pass / {fail} fail / {expect} 次断言，{files} 个文件（bun {bun}）。",
    ),
]

CHANGELOG_ANCHOR = r"^- \*\*实测读数\*\*"
CHANGELOG_REPLACEMENT = (
    "- **实测读数**（由 scripts/doc-stats.py 于 {date} 生成）：`bun test` = {pass} pass / {fail} fail / "
    "{expect} expect() calls / {tests} tests across {files} files；`bun run build`（bun {bun}）重建 "
    "`index.js` {kb} KB（{bytes} 字节，sha256 `{sha}`），产物内 `[NEEDS USER]` 命中 {needs_user}，"
    "`setInterval(` 命中 {set_interval}。"
)


def plan_updates(lines, rules, bounds=None):
    plan = []
    lo, hi = bounds if bounds else (0, len(lines))
    for pattern, replacement in rules:
        hits = [i for i in range(lo, hi) if re.match(pattern, lines[i])]
        if len(hits) != 1:
            sys.exit("expected exactly 1 anchor for %r, found %d" % (pattern, len(hits)))
        plan.append((hits[0], replacement.format(**STATS)))
    return plan


def load_lines(path):
    with open(path, "r", encoding="utf-8", newline="") as handle:
        return handle.read().split("\n")


STATS = {}


def find_entry_bounds(lines):
    start = None
    end = len(lines)
    for i, line in enumerate(lines):
        if line.startswith(CURRENT_ENTRY):
            start = i
        elif start is not None and line.startswith("## "):
            end = i
            break
    if start is None:
        sys.exit("CHANGELOG: %s block not found" % CURRENT_ENTRY)
    return start, end


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="compare only, exit 1 on drift")
    args = parser.parse_args()

    STATS.update(collect())

    readme_lines = load_lines(README)
    changelog_lines = load_lines(CHANGELOG)
    entry = find_entry_bounds(changelog_lines)

    jobs = [
        (README, readme_lines, plan_updates(readme_lines, README_RULES)),
        (CHANGELOG, changelog_lines, plan_updates(changelog_lines, [(CHANGELOG_ANCHOR, CHANGELOG_REPLACEMENT)], entry)),
    ]

    drift = False
    for path, lines, plan in jobs:
        for idx, new in plan:
            same = lines[idx] == new
            drift = drift or not same
            print("%s:%d %s" % (path, idx + 1, "ok" if same else "drift"))
            if not same:
                print("  now: %s" % lines[idx])
                print("  new: %s" % new)
                lines[idx] = new

    if args.check:
        sys.exit(1 if drift else 0)

    for path, lines in ((README, readme_lines), (CHANGELOG, changelog_lines)):
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write("\n".join(lines))
    print("updated %s and %s" % (README, CHANGELOG))


if __name__ == "__main__":
    main()
