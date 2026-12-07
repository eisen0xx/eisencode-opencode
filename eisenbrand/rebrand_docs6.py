#!/usr/bin/env python3
"""Stage 6: root docs rewrite for eisencode.

- README.md: product README (no upstream logos, no npm/Discord badges)
- CHANGELOG.md: fresh eisencode baseline
- CONTRIBUTING.md: slim dev doc
- SECURITY.md: rebranded, advisory link points at the fork
- AGENTS.md: CLI binary refs + default branch + scope example
- LICENSE: keep MIT, add eisencode line while retaining upstream notice (MIT requires it)
- delete README.<lang>.md translations and the upstream logo SVGs
"""
import re
from pathlib import Path

R = Path(__file__).resolve().parents[1]

README = """# eisencode

<div align=\"center\"><img src=\".github/assets/eisencode-logo.svg\" alt=\"EISEN CODE\" width=\"430\"></div>

eisencode is a coding agent for the terminal, the browser, and the desktop,
built around the **eisen** model series served from `eisencode.tech`.

The CLI (`eisencode`), the TUI, and the Electron desktop app all talk to the
same local server. The `eisen` provider is wired in by default: with a key in
`EISEN_API_KEY` (or `EISENCODE_API_KEY`) the eisen series is ready out of the
box, led by `E-1-Flash`.

## Install

Binaries and desktop builds are published as GitHub release assets:

- CLI: `cli-<platform>.tar.gz` (linux, macOS — amd64/arm64; windows zip)
- Desktop: `eisencode-desktop-<platform>.zip` (unsigned `--dir` builds)

```bash
# from a release page, or with a token for a private repo:
curl -fsSL -H "Authorization: Bearer $GITHUB_TOKEN" -o cli.tar.gz \\
  "https://github.com/eisen0xx/eisencode-opencode/releases/download/eisen-v2.4.1/cli-linux-x64.tar.gz"
tar -xzf cli.tar.gz
./bin/eisencode
```

## Quick start

```bash
export EISEN_API_KEY=...   # or EISENCODE_API_KEY
eisencode                  # start the TUI in the current project
eisencode models           # list the eisen series
```

## Configuration

eisencode reads `eisencode.json` / `eisencode.jsonc` from the project and
`~/.config/eisencode/` from the home directory. The eisen provider points at
`https://eisencode.tech/api/v1` by default and needs no manual setup —
only the key.

## Development

```bash
bun install          # Bun 1.4+ required
bun dev             # CLI + TUI from source
bun run dev:desktop # desktop app
```

Verify from the affected package (never the repo root):

```bash
cd packages/core && bun typecheck && bun run test
```

MIT licensed. Derived from an open-source project (v2.4.1); see LICENSE
for the required attribution.
"""

CHANGELOG = """# Changelog

Release notes for eisencode, newest first.

- **eisen-v2.4.1** — full eisencode rebrand: names, strings, identifiers,
  logos and docs are eisencode-only; the eisen series is the default provider.
  Full notes: <https://github.com/eisen0xx/eisencode-opencode/releases>
"""

CONTRIBUTING = """# Contributing to eisencode

eisencode is a private fork. Changes are made directly on `main`.

## Development

eisencode requires the Bun version in the `packageManager` field of
[`package.json`](./package.json) or newer. From the repository root:

```bash
bun install
bun dev [directory]
```

`bun dev` runs the CLI and TUI. Pass a directory to open another project, or
`.` to open this repository.

To test a development TUI against the installed eisencode background service
and live sessions:

```bash
bun run dev:live [directory]
```

### Packages

- `packages/schema`: shared wire and storage contracts
- `packages/core`: domain behavior and persistence
- `packages/protocol`: public API definitions
- `packages/server`: HTTP server and runtime composition
- `packages/client`: generated TypeScript clients
- `packages/cli`: command-line entrypoint and service lifecycle
- `packages/tui`: terminal interface
- `packages/app`: shared web interface
- `packages/desktop`: Electron desktop application
- `packages/plugin`: plugin API

### Verification

Run typechecks, and tests where defined, from the affected package rather than
the repository root:

```bash
cd packages/core
bun run test
bun typecheck
```

After changing the public Protocol or Server `HttpApi`, run `bun run generate`
from `packages/client`; never edit generated client files directly.

Follow the repository [style guide](./AGENTS.md).

## Commits

Use conventional commit-style messages: `type(scope): summary`. Valid types are
`feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. Scopes are optional;
use the affected package or area when helpful, e.g. `core`, `tui`, `app`,
`desktop`, `sdk`, or `plugin`.
"""

SECURITY = """# Security

## Threat Model

### Overview

eisencode is an AI-powered coding assistant that runs locally on your machine.
It provides an agent system with access to powerful tools including shell
execution, file operations, and web access.

### No Sandbox

eisencode does **not** sandbox the agent. The permission system exists as a UX
feature to help users stay aware of what actions the agent is taking — it
prompts for confirmation before executing commands, writing files, etc.
However, it is not designed to provide security isolation.

If you need true isolation, run eisencode inside a Docker container or VM.

### Server Mode

Server mode is opt-in only. When enabled, set `EISENCODE_SERVER_PASSWORD` to
require HTTP Basic Auth. Without this, the server runs unauthenticated (with a
warning). It is the end user's responsibility to secure the server — any
functionality it provides is not a vulnerability.

### Out of Scope

| Category                        | Rationale                                                               |
| ------------------------------- | ----------------------------------------------------------------------- |
| **Server access when opted-in** | If you enable server mode, API access is expected behavior              |
| **Sandbox escapes**             | The permission system is not a sandbox (see above)                      |
| **LLM provider data handling**  | Data sent to your configured LLM provider is governed by their policies |
| **MCP server behavior**         | External MCP servers you configure are outside our trust boundary       |
| **Malicious config files**      | Users control their own config; modifying it is not an attack vector    |

---

# Reporting Security Issues

To report a security issue, use the GitHub Security Advisory
["Report a Vulnerability"](https://github.com/eisen0xx/eisencode-opencode/security/advisories/new)
tab of this repository.
"""

LICENSE = """MIT License

Copyright (c) 2026 eisencode
Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""


def edit(rel, pairs):
    p = R / rel
    t = p.read_text()
    for old, new in pairs:
        if old in t:
            t = t.replace(old, new)
            print(f"edited {rel}: {old[:48]!r}")
        else:
            print(f"NO MATCH {rel}: {old[:48]!r}")
    p.write_text(t)


# 1. full rewrites
for name, text in (("README.md", README), ("CHANGELOG.md", CHANGELOG),
                   ("CONTRIBUTING.md", CONTRIBUTING), ("SECURITY.md", SECURITY),
                   ("LICENSE", LICENSE)):
    (R / name).write_text(text)
    print("rewrote", name)

# 2. AGENTS.md targeted fixes
edit("AGENTS.md", [
    ("- The default branch is `dev`. Base branches and worktrees on `origin/dev`, target PRs at `dev`, and diff against `origin/dev` unless told otherwise.",
     "- The default branch is `main`. Base branches and worktrees on `origin/main`, target changes at `main`, and diff against `origin/main` unless told otherwise."),
    ("to test its TUI against the currently elected `opencode` background server",
     "to test its TUI against the currently elected `eisencode` background server"),
    ("- The script discovers the server with `opencode service status`, injects its private local credential from `opencode service get password`,",
     "- The script discovers the server with `eisencode service status`, injects its private local credential from `eisencode service get password`,"),
    ("use the affected package or area when helpful, e.g. `core`, `opencode`, `tui`, `app`, `desktop`, `sdk`, or `plugin`.",
     "use the affected package or area when helpful, e.g. `core`, `tui`, `app`, `desktop`, `sdk`, or `plugin`."),
])

# 3. delete upstream translations + upstream ornate logos
# (keep .github/assets/eisencode-logo.svg — the fork's own wordmark)
import subprocess
for pat in ("README.*.md", ".github/assets/logo-ornate-*.svg"):
    out = subprocess.run(["git", "ls-files", pat], cwd=R, capture_output=True, text=True).stdout.split()
    for f in out:
        (R / f).unlink()
        print("deleted", f)

# 4. README badge/link residue check in other root files
leftover = subprocess.run(["git", "grep", "-l", "-i", "opencode", "--", "README.md", "CHANGELOG.md",
                           "CONTRIBUTING.md", "SECURITY.md", "AGENTS.md"], cwd=R, capture_output=True, text=True).stdout
print("root-doc opencode residue:", leftover.strip() or "LICENSE only (attribution line, intentional)")
