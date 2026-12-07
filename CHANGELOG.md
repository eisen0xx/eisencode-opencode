# Changelog

Release notes for eisencode, newest first.

## eisen-v2.4.10 — zen free-tier mapping, one-command install everywhere
### Highlights
- **Fix (session)**: the zen free-tier gate maps to the curated free limit
  on any envelope, not just the expected shape.
- **Install**: docs for the npm channel — `npm i -g eisencode`
  (auto-detects, desktop app via `eisencode install`) — and the one-command
  installer covering every platform (asks CLI or desktop, pins the
  eisencode theme).

## eisen-v2.4.9 — cross-platform tier, catalog and TUI polish
### Highlights
- **CI**: a cross-platform tier — native build, lifecycle and run smokes
  and unit tests on linux, macos and windows, on github-hosted runners;
  ripgrep is installed on the runners (the adapter tests need a real rg and
  would otherwise block on the runtime download); the macOS leg gets bash 5
  like the other platforms; the binary artifact step was dropped — the
  release workflow ships the binaries and the account's artifact quota is
  shared.
- **Tests**: the fork's catalog listing is asserted end to end (every
  catalog provider and model is selectable, credentials gate execution);
  the model registry's evictions are awaited before modelState settles; the
  run smoke drives the compiled CLI through a local mock provider; the
  child-runtime spawn tests get explicit generous timeouts — a cold CI
  runner can take seconds to boot bun.
- **Fixes**: house integrations keep their Popular grouping after the
  rebrand, and env keys count as saved connections; the run smoke spawn
  keeps its narrowed pipe types.
- **TUI**: a waiting indicator on `run` — spinner, elapsed time and retry
  status until the model answers; and a model-dialog lag fix — the isSpeed
  catalog scan is gated behind `experimental.speed.base` (201ms → 1ms per
  keystroke over 9000 models).

## eisen-v2.4.7 — cross-platform release, complete
### Highlights
- **Complete release**: 18 assets — all 12 CLI targets plus 6 desktop
  installers (Linux AppImage/deb/rpm, macOS arm64/x64, Windows NSIS exe),
  built and smoke-tested on their own OS runners.
- **macOS fix**: the desktop smoke test piped the ~15k-line models catalog
  through `tee` and died with EAGAIN on macOS; it now writes to a file and
  asserts summary counts (total > 1000, eisen >= 10, E-1-Flash present).
- **Defensive CLI fix**: `models` writes line-by-line with callback
  backpressure instead of one ~1 MB write that can raise EAGAIN on a
  non-blocking pipe.
- **Release publishing fix**: workflows create releases with the
  `EISEN_RELEASE_TOKEN` secret; the default `github.token` gets 403
  "Resource not accessible by integration" on this repo.
- **Docs**: README gained the platform matrix and the current install
  instructions.

## eisen-v2.4.6 — first main-branch release of the rebrand
### Highlights
- **Merged**: the `rebrand` branch (TUI opencode session linking, settings
  schema fix, all-integrations connect menu) shipped as a release.
- **Link opencode sessions** (TUI): a settings toggle plus `[by opencode]`
  rows in the session list; eisencode epilogue preserved. The settings schema
  now persists `link_opencode` instead of stripping it.
- **All integrations in /connect** (TUI): the connect menu lists all ~329
  catalog integrations (was filtered to eisen only), popular providers pinned
  first; eisen still sorts first in the model picker.
- **CI gate fix**: the desktop smoke test no longer bans `opencode/big-pickle`
  (v2.4.4+ lists the full catalog); it asserts the eisen rows instead.
- **Cleanups**: removed a dead `settle` test helper inherited from the upstream
  v2.4.4 merge (TS6133); `bun run check` passes clean before push.

## eisen-v2.4.2 — the eisencode rebrand release

### Highlights

- **Own Name Everywhere**: The CLI, TUI and desktop app install and run as eisencode with eisen marks, settings live under .eisencode, and no upstream names or links remain anywhere in the product.
- **Eisen Series Built In**: The eisen provider ships as the default, with E-1 Flash leading the model catalog behind a key from eisencode.waivy.dev.
- **Desktop Companion**: The desktop app builds and packages for Linux, Windows and macOS from its own workflow alongside the CLI releases.
- **Release Pipeline Per Platform**: Every platform CLI builds in its own runner from a fresh checkout, so releases never exhaust a runner disk again.
- **Lean Tree**: Upstream-only crates, services and site tooling are pruned, leaving a smaller and faster repository to build from.

Earlier releases: <https://github.com/eisen0xx/eisencode-opencode/releases>
