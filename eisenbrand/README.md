# eisenbrand

The rebrand pipeline that turned this repository into **eisencode** — fully
renamed, fully isolated from the upstream fork origin, and shipped as release
`eisen-v2.4.2` (from base `14878f46`, 27 pipeline commits, working tree
`e0dd40d6`).

eisenbrand is a set of small, reviewable stages. Every stage is one Python
file that walks the repo (never `node_modules`, `.git`, `bun.lock`), renames
**case-preservingly** (`opencode` → `eisencode`, `OpenCode` → `Eisencode`,
`OPENCODE` → `EISENCODE`, `openCode` → `eisencode`), prints a report of every
change, and ends in exactly one git commit — so the whole rename can be
reviewed stage by stage.

Each script locates the repo root relative to its own file, so the pipeline
runs from any checkout:

```
python3 eisenbrand/rebrand_scope.py
```

The stages already ran on this tree. They are kept for two reasons: as the
reproducible record of how `eisen-v2.4.2` was cut, and as a tested starting
point if another upstream import ever needs the same treatment.

## Two names, on purpose

- **`eisencode`** — the product: CLI, TUI, desktop app, package names, URLs,
  env vars (`EISENCODE_API_KEY`, `EISEN_API_KEY`), config and data dirs
  (`~/.config/eisencode`, `~/.local/share/eisencode`).
- **`eisen`** — the house provider / integration id: the `eisen` model
  series and the `https://eisencode.tech/api/v1` integration. Provider
  ids in code and tests are `eisen`, never `eisencode`; display names stay
  `Eisencode`. Stages 4b and 8 enforce this split.

## Stages, in the order they ran

| # | Script | What it does |
|---|---|---|
| 1 | `rebrand_scope.py` | internal workspace scope `@opencode/*` → `@eisencode/*` (external `@opencode/pty` kept) |
| 2 | `rebrand_identity.py` | identity: env vars, URLs, wordmarks, config names |
| 3 | `rebrand_bins.py` | binary / bin naming across build scripts and workflows |
| 4 | `rebrand_identifiers.py` | server auth usernames, ACP/MCP client identities, app name sites |
| 5 | `rebrand_identifiers2.py` | remaining identifiers: scheme, headers, flags, namespaces, ids, i18n keys |
| 6 | `rebrand_semantics.py` | semantic fixes — the house provider id is `eisen` |
| 7 | `rebrand_sweep5.py` | blanket case-preserving sweep of the shipped surface, with the protect-list |
| 8 | `rebrand_docs6.py` | root docs rewrite (README / CHANGELOG / CONTRIBUTING / SECURITY / AGENTS / LICENSE) |
| 9 | `rebrand_prune7.py` | prune upstream leftovers, `.opencode` → `.eisencode`, rename opencode-named files and dirs |
| 10 | `rebrand_fix7b.py` | restore the external package names the blanket sweep wrongly renamed |
| 11 | `rebrand_houseid8_fixed.py` | align the house integration id to `eisen` |
| 12 | `rebrand_houseid8b.py` | finish house-id alignment in integration / websearch id positions |
| 13 | `rebrand_tui_ids8c.py` | align house ids in TUI tests/src and app e2e mocks (id positions only) |
| 14 | `rebrand_last9.py` | last stragglers: camelCase identifiers, provider icon sprites, issue templates, `.gitignore`, vscode lock name |
| 15 | `rebrand_notes_fix.py` | release notes, workflow comments, stale `.gitattributes` path |
| 16 | `eisenbrand_finish.py` | the desktop picker: brand the client via load/middleware rewrite while keeping the external package's protocol ids (supports `--dry`) |

## The release gate

`rebrand_final_audit.py` is the audit that gates a release. It buckets every
remaining `opencode` occurrence (any case) in tracked files:

- **KEEP** — external npm package names and their internals
  (`@opencode/pty*`, `@brendonovich/vite-plugin-opencode`, `@textjs/opencode`,
  `opencode-pty` socket paths), the MIT attribution line in `LICENSE`,
  `bun.lock`, and this repository's own GitHub URL (`eisen0xx/eisencode-opencode`).
- **REVIEW** — vendored pty wrapper and `patches/`.
- **FIX** — anything in the shipped product surface.

```
python3 eisenbrand/rebrand_final_audit.py
# KEEP: ...  REVIEW: ...  FIX (product surface): 0 lines   <- required
```

## Helpers

- `rebrand_final_audit.py` — the isolation audit above; run it after any
  change, `0 FIX` lines is the bar.
- `qr-regen.ts` — regenerates `packages/util/test/fixtures/qr.json` with the
  `uqr` reference encoder (the package the fixtures were originally generated
  with) after payload renames. Where a longer payload would bump the QR
  version, the payload is trimmed (one word of a repeat pattern, or one url
  of a JSON array) so the original fixture versions — and the jsQR
  version-23 exclusion — stay meaningful. Idempotent on an up-to-date tree:

  ```
  bun run eisenbrand/qr-regen.ts   # then: git diff --stat packages/util/test/fixtures/qr.json
  ```

## Why some `opencode` spellings must survive

The sweep is not allowed to rename everything: `@opencode/pty` and its
platform packages are external npm dependencies (their names are their install
identity), `@brendonovich/vite-plugin-opencode` is an external dev dependency
wrapped — not forked — by `packages/desktop/script/picker.ts` (its virtual
module ids must keep the `opencode` spelling), and the MIT license line keeps
its original copyright attribution. `rebrand_fix7b.py` exists precisely to
restore these when a blanket pass overreaches.

## History

- `eisen-v2.4.1` — the product-level brand (eisen-only provider, EISEN CODE
  marks, release pipeline).
- `eisen-v2.4.2` — the full isolation, produced by this pipeline: workspace
  scope, identifiers, docs, house ids, protected externals, QR + recorded
  fixtures regenerated, `0 FIX` audit, all 21 workspace test tasks green.
