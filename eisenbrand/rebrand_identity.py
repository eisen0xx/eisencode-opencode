#!/usr/bin/env python3
"""Stage 3: identity rename — env vars, URLs, wordmarks, config names.

Scope: tracked text files, excluding node_modules, bun.lock, .git, and the
non-shipped upstream leftovers (packages/cli-rs, services/site, packages/data,
.opencode) which are handled/removed separately.
"""
import re
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
EXCLUDE_PREFIXES = ("node_modules/", "bun.lock", "packages/cli-rs/", "services/site/", "packages/data/", ".opencode/", "download/")
BIN_SUFFIXES = {".png", ".ico", ".icns", ".jpg", ".jpeg", ".gif", ".webp", ".woff", ".woff2", ".ttf", ".otf", ".zip", ".gz", ".node", ".exe", ".bin", ".mp4", ".webm", ".pdf", ".wasm", ".svg"}


def tracked_files():
    out = subprocess.run(["git", "ls-files"], cwd=REPO, capture_output=True, text=True, check=True).stdout
    return [REPO / line for line in out.splitlines() if line.strip()]


def load_all():
    files = []
    for f in tracked_files():
        rel = f.relative_to(REPO).as_posix()
        if any(rel.startswith(p) for p in EXCLUDE_PREFIXES):
            continue
        if f.suffix.lower() in BIN_SUFFIXES:
            continue
        try:
            files.append((f, f.read_text()))
        except (UnicodeDecodeError, IsADirectoryError):
            continue
    return files


counts = {}


def bump(name, n=1):
    counts[name] = counts.get(name, 0) + n


def apply(files, name, old, new, path_filter=None):
    """Replace `old` -> `new` in every file (optionally filtered by path substring). Fresh read per file."""
    n_total = 0
    for f, _ in files:
        if path_filter and path_filter not in f.relative_to(REPO).as_posix():
            continue
        try:
            text = f.read_text()
        except (FileNotFoundError, UnicodeDecodeError):
            continue
        if old in text:
            n = text.count(old)
            f.write_text(text.replace(old, new))
            n_total += n
    bump(name, n_total)


files = load_all()
print(f"loaded {len(files)} text files")

# --- URLs ---------------------------------------------------------------
apply(files, "go-url", "https://opencode.ai/go", "https://eisencode.tech/pricing")
apply(files, "opencode.ai->waivy", "https://opencode.ai", "https://eisencode.tech")

# --- env vars: OPENCODE_* -> EISENCODE_* --------------------------------
env_re = re.compile(r"OPENCODE_([A-Z0-9_]+)")
env_total = 0
for f, _ in files:
    try:
        text = f.read_text()
    except (FileNotFoundError, UnicodeDecodeError):
        continue
    new, n = env_re.subn(lambda m: "EISENCODE_" + m.group(1), text)
    if n:
        f.write_text(new)
        env_total += n
bump("env-vars", env_total)

# --- i18n wordmark (all languages) --------------------------------------
for f, _ in files:
    rel = f.relative_to(REPO).as_posix()
    if not rel.startswith("packages/ui/src/i18n/"):
        continue
    try:
        text = f.read_text()
    except (FileNotFoundError, UnicodeDecodeError):
        continue
    n = text.count("OpenCode Go") + text.count("OpenCode")
    if n:
        f.write_text(text.replace("OpenCode Go", "eisencode").replace("OpenCode", "eisencode"))
        bump("i18n-wordmark", n)

# --- TUI visible strings -------------------------------------------------
apply(files, "upsell-title", "Free limit reached", "Usage limit reached", path_filter="dialog-go-upsell")
apply(files, "upsell-line",
      "OpenCode Go gives you reliable access to the best open-source models for $10/month.",
      "Top up your eisencode credits at eisencode.tech/pricing to keep going.", path_filter="dialog-go-upsell")
apply(files, "upsell-actions",
      "\"don't show again\", \"dismiss\", \"subscribe\"",
      "\"don't show again\", \"dismiss\", \"get credits\"", path_filter="dialog-go-upsell")
apply(files, "upsell-actions-narrow",
      "\"dismiss\", \"subscribe\"",
      "\"dismiss\", \"get credits\"", path_filter="dialog-go-upsell")
apply(files, "upsell-action-cmp", 'action === "subscribe"', 'action === "get credits"', path_filter="dialog-go-upsell")
apply(files, "stats-title", "opencode / stats", "eisencode / stats", path_filter="system/stats")
apply(files, "free-models-line", "OpenCode includes free models so you can start immediately.",
      "eisencode includes the eisen model series so you can start immediately.", path_filter="sidebar/footer")

# --- CLI visible strings --------------------------------------------------
apply(files, "cli-upgrade-desc", "Upgrade OpenCode to the latest or a specific version",
      "Upgrade eisencode to the latest or a specific version", path_filter="packages/cli")
apply(files, "cli-root-name", 'EISENCODE_CLI_NAME === "string" ? EISENCODE_CLI_NAME : "opencode"',
      'EISENCODE_CLI_NAME === "string" ? EISENCODE_CLI_NAME : "eisencode"')

# --- config file names ----------------------------------------------------
apply(files, "config-names-array", 'export const names = ["opencode.json", "opencode.jsonc"]',
      'export const names = ["eisencode.json", "eisencode.jsonc"]')
apply(files, "dot-opencode-dir", '".claude", ".agents", ".opencode", ...names', '".claude", ".agents", ".eisencode", ...names')
apply(files, "dot-opencode-filter", '[".agents", ".claude", ".opencode"]', '[".agents", ".claude", ".eisencode"]')

for k, v in sorted(counts.items()):
    print(f"{k}: {v}")
