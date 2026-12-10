# Changelog

Release notes for eisencode, newest first.

## eisen-v2.4.15 — open opencode sessions; the updater always finds a release
### Highlights
- **Feature (session)**: opencode sessions are now openable everywhere, not
  just listed. `eisencode -s <session-id>` (and `run`, `--continue` and the
  TUI's session list) imports a session created by the local `opencode` CLI
  with its full message history — keeping the original id — and resumes it
  inside eisencode; importing twice simply opens it. Selecting a `[by
  opencode]` row in the TUI opens it, and the GUI's session search lists
  opencode sessions and imports them on open. The opencode database is only
  ever read.
- **Fix (updater)**: `eisencode upgrade` again finds releases: the update
  check falls back to the public GitHub releases of eisen0xx/eisencode-install
  when eisencode.tech does not answer, and a curl-method upgrade falls back
  to the repo's installer the same way. Self-update keeps working from any
  install (curl, npm, bun, pnpm, yarn, brew, winget).
- New endpoints: `GET /api/experimental/session/linked-opencode` (sessions
  not yet imported) and `POST /api/experimental/session/import-opencode`
  (idempotent import). `EISEN_OPENCODE_DB` overrides the opencode database
  location.

## eisen-v2.4.14 — a retryable failure never stops the session
### Highlights
- **Fix (session)**: retryable failures — dropped streams, provider 5xx,
  rate limits, timeouts, network outages — no longer stop the run after a
  fixed allowance (10 general / 6 timeout). Gaps stay capped (10s, 30s while
  unreachable), the banner keeps counting, and the task resumes on its own
  when the upstream or network returns; interrupt any time.
- **Fix (ai)**: the 2.4.13 frame skip shipped broken — it called an Effect
  API that does not exist in this version, so the first undecodable frame
  crashed every eisen stream. Invalid frames are now really skipped, and a
  mid-stream bad frame no longer kills a call that completes.
- **Fix (session)**: compaction keeps its own bounded budget (10 retries) —
  its failure is a recorded outcome, not a lost task.
- Non-retryable errors (auth, billing, bad request) still stop the call
  immediately.

## eisen-v2.4.13 — sessions survive flaky upstreams
### Highlights
- **Fix (ai)**: a stream frame that does not decode (keep-alive, comment,
  protocol extension) is skipped instead of failing with "Invalid
  eisen/eisen-chat stream event" and stopping the session. (The skip shipped
  broken; it is truly fixed in 2.4.14.)
- **Fix (session)**: a burst of timed-out attempts no longer stops the
  session after the "attempt 3" retry banner — the timeout allowance rose
  to 6. (Removed entirely in 2.4.14.)
- **Engine**: eisenfree 0.1.2 — long generations are never killed by a fixed
  deadline: a stream watchdog (idle 240s, reset by every event) replaces the
  total request budget. Upgrade: `curl -fsSL https://eisencode.tech/eisenfree.sh | bash`

## eisen-v2.4.12 — free opencode models in eisencode, smarter ports
### Highlights
- **Feature**: `eisencode free models | run | chat | gui | serve` — the
  opencode free models with no account and no key, powered by the eisenfree
  engine (`curl -fsSL https://eisencode.tech/eisenfree.sh | bash`).
- **Fix (network)**: eisencode never sits on an opencode port — a port-less
  `serve` takes an ephemeral port instead of walking upstream opencode's
  4096+ range, and the service-channel ports never collide with opencode's
  (4096-4099, 0xc0de, 0xc0df).

## eisen-v2.4.11 — everything points at eisencode.tech
### Highlights
- **Domain**: the updater, config schema, docs and feedback links point at
  eisencode.tech; eisencode.waivy.dev 308-redirects there, and the machine
  endpoints answer on both hosts. The update service answers at
  `https://eisencode.tech/update/api`.
- **Fix (sessions)**: linked opencode CLI sessions are read from the current
  session_v2 schema (title falls back to the slug); unknown schemas degrade
  to no linked rows instead of erroring.
- **Install**: `curl -fsSL https://eisencode.tech/install.sh | bash`.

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
- **Eisen Series Built In**: The eisen provider ships as the default, with E-1 Flash leading the model catalog behind a key from eisencode.tech.
- **Desktop Companion**: The desktop app builds and packages for Linux, Windows and macOS from its own workflow alongside the CLI releases.
- **Release Pipeline Per Platform**: Every platform CLI builds in its own runner from a fresh checkout, so releases never exhaust a runner disk again.
- **Lean Tree**: Upstream-only crates, services and site tooling are pruned, leaving a smaller and faster repository to build from.

Earlier releases: <https://github.com/eisen0xx/eisencode-opencode/releases>
