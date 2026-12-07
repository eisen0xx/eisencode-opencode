#!/usr/bin/env python3
"""Stage 4: remaining identifier renames (scheme, headers, flags, namespaces, ids, i18n keys).

Ordered longest/most-specific first; the blanket quoted "opencode" pass runs last.
Scope: packages/, script/, sdks/, .github/, root config files, tests included.
Excluded: node_modules, bun.lock, packages/cli-rs, packages/data, services/*,
.opencode/, and the three skill markdown docs (rewritten separately).
"""
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
EXCLUDE_PREFIXES = ("node_modules/", "bun.lock", "packages/cli-rs/", "services/", "packages/data/", ".opencode/", "download/")
SKIP_FILES = {
    "packages/core/src/plugin/skill/opencode.md",
    "packages/core/src/plugin/skill/opencode-api.md",
    "packages/core/src/plugin/skill/report.md",
}
BIN_SUFFIXES = {".png", ".ico", ".icns", ".jpg", ".jpeg", ".gif", ".webp", ".woff", ".woff2", ".ttf", ".otf", ".zip", ".gz", ".node", ".exe", ".bin", ".mp4", ".webm", ".pdf", ".wasm", ".svg"}

REPLACEMENTS = [
    ("opencode://", "eisencode://"),
    ("x-opencode-", "x-eisencode-"),
    ("opencode.local", "eisencode.local"),
    ("app.opencode.ai", "app.eisencode.tech"),
    ("www.opencode.ai", "www.eisencode.tech"),
    ('"opencode.json', '"eisencode.json'),
    ("opencode_api", "eisencode_api"),
    ("tools.opencode.", "tools.eisencode."),
    ('"opencode.session"', '"eisencode.session"'),
    ("opencode_session_", "eisencode_session_"),
    ("skill://opencode", "skill://eisencode"),
    ('id: "opencode.', 'id: "eisencode.'),
    ('ID.make("opencode")', 'ID.make("eisencode")'),
    ("provider.connect.opencode.", "provider.connect.eisen."),
    ("dialog.provider.opencode.", "dialog.provider.eisen."),
    ("OpenCode Free", "eisen Free"),
    ('"OpenCode"', '"eisencode"'),
    ('.opencode"', '.eisencode"'),
    ('.opencode/', '.eisencode/'),
    ('"opencode"', '"eisencode"'),
]


def tracked_files():
    out = subprocess.run(["git", "ls-files"], cwd=REPO, capture_output=True, text=True, check=True).stdout
    return [REPO / line for line in out.splitlines() if line.strip()]


counts = {}
for f in tracked_files():
    rel = f.relative_to(REPO).as_posix()
    if any(rel.startswith(p) for p in EXCLUDE_PREFIXES) or rel in SKIP_FILES:
        continue
    if f.suffix.lower() in BIN_SUFFIXES:
        continue
    try:
        text = f.read_text()
    except (UnicodeDecodeError, IsADirectoryError, FileNotFoundError):
        continue
    orig = text
    for old, new in REPLACEMENTS:
        if old in text:
            counts[old] = counts.get(old, 0) + text.count(old)
            text = text.replace(old, new)
    if text != orig:
        f.write_text(text)

for old, n in sorted(counts.items(), key=lambda kv: -kv[1]):
    print(f"{n:5d}  {old} -> (renamed)")
print(f"total classes touched: {len(counts)}")
