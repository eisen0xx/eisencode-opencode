#!/usr/bin/env python3
"""Stage 5: final sweep — blanket case-preserving rename of every remaining
'opencode' occurrence in the SHIPPED surface, with a protect-list for the
external npm dependency names that must keep resolving.

Protected (kept verbatim, functional external npm deps):
  - @opencode/pty  and  @opencode/pty-<platform>   (external native pty packages)

Also handles, BEFORE the blanket pass:
  - models.opencode.ai / console.opencode.ai / app.opencode.ai hosts
  - anomalyco/opencode github URLs -> eisen0xx/eisencode-opencode
  - @opencode-ai/<x> (external npm scope in bun.lock) -> left verbatim

Order inside the blanket pass (per file, single read/write):
  1. stash protected tokens behind sentinels
  2. OPENCODE -> EISENCODE
  3. Opencode -> Eisencode
  4. OpenCode -> Eisencode
  5. opencode -> eisencode
  6. restore sentinels
"""
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
EXCLUDE_PREFIXES = ("node_modules/", "bun.lock", "packages/cli-rs/", "services/",
                    "packages/data/", ".opencode/", "download/", ".git",
                    "README", "CHANGELOG", "LICENSE", "SECURITY", "CONTRIBUTING", "AGENTS")

PROTECT = [
    "@opencode/pty",
]

REPORT_ONLY = "--report" in sys.argv


def tracked_files():
    out = subprocess.run(["git", "ls-files"], cwd=REPO, capture_output=True, text=True, check=True).stdout
    return [REPO / line for line in out.splitlines() if line.strip()]


def protect(text):
    for i, tok in enumerate(PROTECT):
        text = text.replace(tok, f"\x00P{i}\x00")
    return text


def restore(text):
    for i, tok in enumerate(PROTECT):
        text = text.replace(f"\x00P{i}\x00", tok)
    return text


def sweep(text):
    n = 0
    for old, new in (("OPENCODE", "EISENCODE"), ("Opencode", "Eisencode"),
                     ("OpenCode", "Eisencode"), ("opencode", "eisencode")):
        c = text.count(old)
        n += c
        text = text.replace(old, new)
    return text, n


def main():
    pre_rules = [
        ("models.opencode.ai", "eisencode.tech/api/models-dev"),
        ("console.opencode.ai", "app.eisencode.tech"),
        ("app.opencode.ai", "app.eisencode.tech"),
        ("anomalyco/opencode", "eisen0xx/eisencode-opencode"),
    ]
    stats = {}
    total = 0
    for f in tracked_files():
        rel = f.relative_to(REPO).as_posix()
        if any(rel.startswith(p) or rel == p for p in EXCLUDE_PREFIXES):
            continue
        if f.suffix.lower() in {".png", ".ico", ".icns", ".jpg", ".jpeg", ".gif",
                                ".webp", ".woff", ".woff2", ".ttf", ".otf", ".zip",
                                ".gz", ".node", ".exe", ".bin", ".mp4", ".webm",
                                ".pdf", ".wasm", ".svg", ".lock"}:
            continue
        try:
            orig = f.read_text()
        except (UnicodeDecodeError, IsADirectoryError, FileNotFoundError):
            continue
        text = orig
        for old, new in pre_rules:
            if old in text:
                stats[old] = stats.get(old, 0) + text.count(old)
                text = text.replace(old, new)
        protected = protect(text)
        swept, n = sweep(protected)
        text = restore(swept)
        if text != orig:
            total += n
            if not REPORT_ONLY:
                f.write_text(text)
    print("pre-rules:")
    for k, v in sorted(stats.items()):
        print(f"  {v:5d}  {k}")
    print(f"blanket replacements: {total}")
    print("report only" if REPORT_ONLY else "files rewritten")


if __name__ == "__main__":
    main()
