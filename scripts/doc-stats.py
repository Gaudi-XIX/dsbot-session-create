"""Regenerate the build/test stats lines in README.md and CHANGELOG.md.

Runs `bun run build` and `bun test`, parses the readings, and rewrites the two
stats lines in place. `--check` compares without touching any tracked file: it
builds into `.tmp/` and exits 1 on drift, including when the committed
`index.js` no longer matches a fresh build of `src/`.
Resolve bun from PATH or the BUN environment variable.
"""

import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
README = os.path.join(ROOT, "README.md")
CHANGELOG = os.path.join(ROOT, "CHANGELOG.md")
PACKAGE = os.path.join(ROOT, "package.json")
BUILT = os.path.join(ROOT, "index.js")
DATE_TOKEN = "\x01DATE\x01"
DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")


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


def package_json():
    with open(PACKAGE, "r", encoding="utf-8") as handle:
        return json.load(handle)


def package_version():
    return package_json()["version"]


def build_args(outfile):
    """The package's own build command, retargeted at `outfile`."""
    script = shlex.split(package_json()["scripts"]["build"])
    args = script[1:]  # drop the leading `bun`
    for i, arg in enumerate(args):
        if arg.startswith("--outfile="):
            args[i] = "--outfile=%s" % outfile
        elif arg == "--outfile" and i + 1 < len(args):
            args[i + 1] = outfile
    return args


def bun_path():
    bun = shutil.which(os.environ.get("BUN", "bun"))
    if not bun:
        sys.exit("bun not found on PATH; set BUN=<path-to-bun>")
    return bun


def build(bun, check):
    """Return (bytes, stale). In check mode nothing tracked is written."""
    if not check:
        run([bun, "run", "build"])
        with open(BUILT, "rb") as handle:
            return handle.read(), False

    scratch = os.path.join(ROOT, ".tmp")
    os.makedirs(scratch, exist_ok=True)
    fresh = os.path.join(scratch, "doc-stats-check.js")
    try:
        run([bun] + build_args(fresh))
        with open(fresh, "rb") as handle:
            fresh_bytes = handle.read()
    finally:
        if os.path.exists(fresh):
            os.remove(fresh)
    with open(BUILT, "rb") as handle:
        committed = handle.read()
    return fresh_bytes, fresh_bytes != committed


def kb_of(nbytes):
    """Decimal kilobytes, matching what `bun build` prints."""
    return f"{nbytes / 1000:.2f}"


def collect(check):
    bun = bun_path()
    blob, stale = build(bun, check)
    _, test_err = run([bun, "test"])
    bun_version, _ = run([bun, "--version"])
    bun_version = bun_version.strip()

    (passed,) = grab(r"^\s*(\d+) pass$", test_err, "pass count")
    (failed,) = grab(r"^\s*(\d+) fail$", test_err, "fail count")
    (expects,) = grab(r"^\s*(\d+) expect\(\) calls$", test_err, "expect count")
    (tests, files) = grab(r"Ran (\d+) tests across (\d+) files", test_err, "file count")

    return {
        "date": date.today().isoformat(),
        "bun": bun_version,
        "pass": passed,
        "fail": failed,
        "expect": expects,
        "tests": tests,
        "files": files,
        "bytes": f"{len(blob):,}",
        "kb": kb_of(len(blob)),
        "sha": hashlib.sha256(blob).hexdigest(),
        "needs_user": str(blob.count(b"[NEEDS USER]")),
        "set_interval": str(blob.count(b"setInterval(")),
        "stale": stale,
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
        r"^- `bun test`：\d+ pass / \d+ fail / \d+ 次断言，\d+ 个文件（bun [\d.]+）。$",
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
        raw = handle.read()
    eol = "\r\n" if "\r\n" in raw else "\n"
    return raw.replace("\r\n", "\n").split("\n"), eol


def find_entry_bounds(lines, heading):
    """Bounds of the one version block whose heading is exactly `heading`."""
    def is_heading(line):
        return line == heading or line.startswith(heading + " ") or line.startswith(heading + " ·")

    starts = [i for i, line in enumerate(lines) if is_heading(line)]
    if len(starts) != 1:
        sys.exit("CHANGELOG: expected exactly 1 heading %r, found %d" % (heading, len(starts)))
    start = starts[0]
    end = len(lines)
    for i in range(start + 1, len(lines)):
        if lines[i].startswith("## "):
            end = i
            break
    return start, end


STATS = {}


def undated(line):
    return DATE_RE.sub(DATE_TOKEN, line)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="compare only; exit 1 on drift")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    STATS.update(collect(args.check))
    stale = STATS.pop("stale")
    heading = "## %s" % package_version()

    readme_lines, readme_eol = load_lines(README)
    changelog_lines, changelog_eol = load_lines(CHANGELOG)
    entry = find_entry_bounds(changelog_lines, heading)

    jobs = [
        (README, readme_lines, readme_eol, plan_updates(readme_lines, README_RULES)),
        (CHANGELOG, changelog_lines, changelog_eol,
         plan_updates(changelog_lines, [(CHANGELOG_ANCHOR, CHANGELOG_REPLACEMENT)], entry)),
    ]

    drift = stale
    if stale:
        print("%s is stale: a fresh build of src/ differs from the committed artifact" % BUILT)
    for path, lines, _, plan in jobs:
        for idx, new in plan:
            same = undated(lines[idx]) == undated(new)
            drift = drift or not same
            print("%s:%d %s" % (path, idx + 1, "ok" if same else "drift"))
            if not same:
                print("  now: %s" % lines[idx])
                print("  new: %s" % new)
                lines[idx] = new

    if args.check:
        sys.exit(1 if drift else 0)

    if drift:
        scratch_dir = os.path.join(ROOT, ".tmp")
        os.makedirs(scratch_dir, exist_ok=True)
        for path, lines, eol in ((README, readme_lines, readme_eol),
                                 (CHANGELOG, changelog_lines, changelog_eol)):
            scratch = os.path.join(scratch_dir, "%s.%d.tmp" % (os.path.basename(path), os.getpid()))
            with open(scratch, "w", encoding="utf-8", newline="") as handle:
                handle.write(eol.join(lines))
            os.replace(scratch, path)
    print("%s %s and %s" % ("updated" if drift else "unchanged:", README, CHANGELOG))


if __name__ == "__main__":
    main()
