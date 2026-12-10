// link-opencode.ts — bridge to the local opencode sqlite store.
//
// Purpose: when the user enables "Link opencode sessions" in settings, the
// session list ALSO shows sessions created by the plain `opencode` CLI, each
// tagged "[by opencode]" on the right of the row. Read-only: we never write to
// the opencode DB. If opencode is uninstalled, its DB is missing, or its
// schema is not one we know, everything degrades to "no linked sessions".
//
// We shell out to the `sqlite3` CLI only when present; every failure path
// returns an empty list, so linking can never break the TUI.

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

export type LinkedSession = {
  id: string
  title: string
  time_updated: number
  directory: string
  project_id: string
}

const dbPath = () =>
  process.env.EISEN_OPENCODE_DB ?? path.join(homedir(), ".local/share/opencode/opencode.db")

function sqliteAvailable(): boolean {
  return process.env.EISEN_LINK_SQLITE === "0" ? false : true
}

// Read linked sessions by asking the `sqlite3` CLI for JSON. Both the current
// opencode schema (session_v2, where the title falls back to the slug) and
// the legacy v1 schema (session) are supported; anything else links nothing.
export function readLinkedSessions(limit = 50): LinkedSession[] {
  if (process.env.EISEN_LINK_OPENCODE === "0") return []
  const file = dbPath()
  if (!existsSync(file)) return []
  if (!sqliteAvailable()) return []
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
  const run = (sql: string) =>
    execFileSync("sqlite3", ["-json", file, sql], {
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env },
    }).trim()
  try {
    // Which schema does this DB speak? session_v2 is current, session is v1.
    const tables = run("select name from sqlite_master where type = 'table'")
    let schema: "v2" | "v1" | undefined
    if (tables.includes("session_v2")) schema = "v2"
    else if (tables.includes('"session"')) schema = "v1"
    if (schema === undefined) return []
    const sql =
      schema === "v2"
        ? `select id, coalesce(nullif(title, ''), slug, '') as title, time_updated, coalesce(directory, '') as directory, coalesce(project_id, '') as project_id from session_v2 order by time_updated desc limit ${limit};`
        : `select id, coalesce(title, '') as title, time_updated, coalesce(directory, '') as directory, coalesce(project_id, '') as project_id from session order by time_updated desc limit ${limit};`
    const out = run(sql)
    if (!out) return []
    const rows = JSON.parse(out) as LinkedSession[]
    return Array.isArray(rows) ? rows : []
  } catch {
    // sqlite3 missing, DB locked, or an unknown schema — linking must never break the TUI
    return []
  }
}

// True when the settings toggle links opencode sessions into lists.
export function linkEnabled(config: { key?: string }): boolean {
  const v = (config as Record<string, unknown>)["link_opencode"]
  return v === undefined ? true : v === true || v === "true"
}

// Marker shown on the right of linked rows.
export const byOpenCodeTag = "[by opencode]"
