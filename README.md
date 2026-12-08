# eisencode

<div align="center"><img src=".github/assets/eisencode-logo.svg" alt="EISEN CODE" width="430"></div>

eisencode is a coding agent for the terminal, the browser, and the desktop,
built around the **eisen** model series served from `eisencode.tech`.

The CLI (`eisencode`), the TUI, and the Electron desktop app all talk to the
same local server. The `eisen` provider is wired in by default: with a key in
`EISEN_API_KEY` (or `EISENCODE_API_KEY`) the eisen series is ready out of the
box, led by `E-1-Flash`.

## Install

**One command — macOS / Linux:**

```bash
curl -fsSL https://github.com/eisen0xx/eisencode-install/raw/main/install-eisencode.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://github.com/eisen0xx/eisencode-install/raw/main/install-eisencode.ps1 | iex
```

**npm** (auto-detects too; the desktop app comes via `eisencode install`):

```bash
npm install -g eisencode
```

The installers auto-detect OS, CPU arch (x64/arm64), libc (glibc/musl) and
AVX2, then ask **CLI, desktop app, or both** (default: CLI; the desktop app
is offered wherever a build exists). The shell/PowerShell installers put the
CLI in `~/.local/bin/eisencode` (Linux/macOS) or
`%LOCALAPPDATA%\eisencode\bin` (Windows); the npm package vendors the binary
next to itself and forwards every command to the real CLI. All of them pin
the `eisencode` theme so CLI, TUI and desktop share the same look, and keep
existing auth/sessions in `~/.local/share/eisencode`.

Non-interactive: pipe with `bash -s -- --cli` (or `--gui` / `--all`), pin a
version with `--version eisen-v2.4.10` or `EISEN_VERSION=…`, plan only with
`--dry-run`, remove with `--uninstall`. v2.4.9+ binaries are mirrored in the
public distribution repo `alaeen/eisencode-opencode` (this repo stays
private); the old `EISEN_VERSION=v2.4.7` linux flow still works with its
release-asset + codeload xz-parts fallbacks.



Binaries and desktop builds are published as GitHub release assets (latest:
`eisen-v2.4.10`, in the public mirror `alaeen/eisencode-opencode`). Every
target is built in its own CI runner from a fresh checkout, and the binary is
smoke-tested on the runner itself (`--version`, `models`, and the eisen
catalog rows) before the asset ships.

| Platform | CLI targets |
|---|---|
| Linux (glibc) | `cli-linux-x64`, `cli-linux-x64-baseline`, `cli-linux-arm64` |
| Linux (musl / Alpine) | `cli-linux-x64-musl`, `cli-linux-x64-baseline-musl`, `cli-linux-arm64-musl` |
| macOS (Apple Silicon) | `cli-darwin-arm64` |
| macOS (Intel) | `cli-darwin-x64`, `cli-darwin-x64-baseline` |
| Windows | `cli-windows-x64`, `cli-windows-x64-baseline`, `cli-windows-arm64` |

Desktop packages: `.deb` / `.rpm` / `.AppImage` (linux x64), `.zip` (macOS
arm64 + x64), `.exe` (windows x64) — the installer picks the right one.

```bash
# from the public mirror release page, no token needed:
curl -fsSL -o cli.tar.gz \
  "https://github.com/alaeen/eisencode-opencode/releases/download/eisen-v2.4.10/cli-linux-x64.tar.gz"
tar -xzf cli.tar.gz
./eisencode --version   # eisencode v2.4.10
```

## Quick start

```bash
export EISEN_API_KEY=...   # or EISENCODE_API_KEY
eisencode                  # start the TUI in the current project
eisencode models           # lists the full catalog; eisen/ rows lead it
eisencode auth login       # integration: eisen — paste an sk_eis_ key
```

`eisencode models` prints the whole provider catalog (several thousand rows);
the eleven `eisen/` models are the house series, with `eisen/E-1-Flash` the
default.

## Reliability

Long unattended tasks keep running through anything transient:

- A retryable failure — a dropped stream, a provider 5xx, a rate limit, a
  timed-out attempt — never stops the session. It retries with capped gaps
  (10s normally, 30s while the provider's host is unreachable) for as long as
  it takes; the retry banner counts every attempt, and you can interrupt at
  any time. A network outage rides out: the task resumes on its own when the
  network returns.
- A stream frame that does not decode — a keep-alive, a comment, a provider's
  protocol extension — is skipped; a generation that completes past a bad frame
  is not killed by it.
- Non-retryable errors (auth, billing, a bad request) still stop the call
  immediately.

## Configuration

eisencode reads `eisencode.json` / `eisencode.jsonc` from the project and
`~/.config/eisencode/` from the home directory. The eisen provider points at
`https://eisencode.tech/api/v1` by default and needs no manual setup —
only the key.


## Session linking (new)
The TUI can show sessions created by the upstream `opencode` CLI alongside
eisencode ones: enable it in Settings ("link opencode sessions"); those
sessions appear in the session list marked `[by opencode]`. The `/connect`
menu now offers every catalog integration (~329), with the popular providers
pinned first and eisen always at the top of the model picker.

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
