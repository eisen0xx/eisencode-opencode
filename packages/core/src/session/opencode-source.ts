export * as OpencodeSource from "./opencode-source.js"

// opencode-source.ts — the read-only readers for the local opencode CLI's
// sqlite store. Both the current opencode schema (session_v2 with structured
// session_message rows) and the legacy v1 schema (message/part rows with JSON
// data) are supported; anything else degrades to "session not found". The
// opencode database is only ever opened read-only.
//
// This module deliberately imports nothing from the session service graph —
// store, history, transfer — so session/linked.ts and import-opencode.ts can
// both read from it without module cycles.

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { V1Migration } from "../database/v1-migration.js"
import { Project } from "../project.js"

export type SourceSqlite = {
  all: (sql: string, params?: unknown[]) => Record<string, unknown>[]
  close: () => void
}

const opencodeDbPath = () =>
  process.env.EISEN_OPENCODE_DB ?? path.join(homedir(), ".local/share/opencode/opencode.db")

function openSource(file: string): SourceSqlite | undefined {
  // bun first, then node:sqlite (22.5+); a runtime without sqlite degrades to
  // "not found" — linking must never break the server.
  try {
    if (typeof (globalThis as { Bun?: unknown }).Bun === "object") {
      const bunSqlite = require("bun:sqlite") as {
        Database: new (file: string, options: { readonly: true; strict: true }) => {
          prepare: (sql: string) => { all: (...params: unknown[]) => Record<string, unknown>[] }
          close: () => void
        }
      }
      const db = new bunSqlite.Database(file, { readonly: true, strict: true })
      return { all: (sql, params = []) => db.prepare(sql).all(...params), close: () => db.close() }
    }
  } catch {
    // fall through to node:sqlite
  }
  try {
    const nodeSqlite = require("node:sqlite") as {
      DatabaseSync: new (file: string, options?: Record<string, unknown>) => {
        prepare: (sql: string) => { all: (...params: unknown[]) => Record<string, unknown>[] }
        close: () => void
      }
    }
    const open = (options?: Record<string, unknown>) => new nodeSqlite.DatabaseSync(file, options)
    const db = open({ readOnly: true, open: true })
    return { all: (sql, params = []) => db.prepare(sql).all(...params), close: () => db.close() }
  } catch {
    return undefined
  }
}

export type SourceMessage = {
  readonly id: string
  readonly type: string
  readonly time_created: number
  readonly data: unknown
}

const SESSION_SELECT = `
  select id,
    coalesce(parent_id, '') as parent_id,
    coalesce(title, '') as title,
    coalesce(agent, '') as agent,
    coalesce(model, '') as model,
    coalesce(cost, 0) as cost,
    coalesce(tokens_input, 0) as tokens_input,
    coalesce(tokens_output, 0) as tokens_output,
    coalesce(tokens_reasoning, 0) as tokens_reasoning,
    coalesce(tokens_cache_read, 0) as tokens_cache_read,
    coalesce(tokens_cache_write, 0) as tokens_cache_write,
    coalesce(time_created, time_updated, 0) as time_created,
    coalesce(time_updated, time_created, 0) as time_updated,
    coalesce(time_busy, 0) as time_busy,
    coalesce(time_idle, 0) as time_idle,
    coalesce(time_viewed, 0) as time_viewed,
    coalesce(time_archived, 0) as time_archived,
    coalesce(directory, '') as directory
`

/** The opencode session plus its messages, projected onto the transfer wire format. */
export function readSource(
  sessionID: string,
): { info: Record<string, unknown>; messages: Record<string, unknown>[]; directory: string | undefined } | undefined {
  if (process.env.EISEN_LINK_OPENCODE === "0") return undefined
  const file = opencodeDbPath()
  if (!existsSync(file)) return undefined
  const db = openSource(file)
  if (!db) return undefined
  try {
    const tables = new Set(
      db
        .all(`select name from sqlite_master where type = 'table'`)
        .map((row) => String(row.name)),
    )
    if (tables.has("session_v2")) {
      const session = db.all(`${SESSION_SELECT} from session_v2 where id = ?`, [sessionID])[0]
      if (!session) return undefined
      const messages = readV2Messages(db, sessionID)
      if (messages === undefined) return undefined
      return { info: projectInfo(session), messages, directory: String(session.directory ?? "") || undefined }
    }
    if (tables.has('"session"') || tables.has("session")) {
      const from = tables.has("session") ? "session" : '"session"'
      const session = db.all(`${SESSION_SELECT} from ${from} where id = ?`, [sessionID])[0]
      if (!session) return undefined
      const messages = readV1Messages(db, session, sessionID)
      if (messages === undefined) return undefined
      return { info: projectInfo(session), messages, directory: String(session.directory ?? "") || undefined }
    }
    return undefined
  } catch {
    // unknown schema, locked database — nothing to open
    return undefined
  } finally {
    db.close()
  }
}

export interface LinkedSession {
  readonly id: string
  readonly title: string | undefined
  readonly time_updated: number
  readonly directory: string
}

/** Linked sessions for list surfaces: newest first, title falls back to the id. */
export function readLinked(limit: number): LinkedSession[] {
  if (process.env.EISEN_LINK_OPENCODE === "0") return []
  const file = opencodeDbPath()
  if (!existsSync(file)) return []
  const db = openSource(file)
  if (!db) return []
  try {
    const tables = new Set(
      db
        .all(`select name from sqlite_master where type = 'table'`)
        .map((row) => String(row.name)),
    )
    const from = tables.has("session_v2") ? "session_v2" : tables.has("session") ? "session" : undefined
    if (!from) return []
    return db
      .all(
        `select id, coalesce(nullif(title, ''), id) as title, coalesce(time_updated, time_created, 0) as time_updated, coalesce(directory, '') as directory
         from ${from} order by time_updated desc limit ${Math.max(1, Math.min(200, limit))}`,
      )
      .map((row) => ({
        id: String(row.id),
        title: row.title === undefined || row.title === null ? undefined : String(row.title),
        time_updated: Number(row.time_updated ?? 0),
        directory: String(row.directory ?? ""),
      }))
  } catch {
    return []
  } finally {
    db.close()
  }
}

function readV2Messages(db: SourceSqlite, sessionID: string): Record<string, unknown>[] | undefined {
  const columns = new Set(
    db.all(`pragma table_info(session_message)`).map((row) => String(row.name)),
  )
  if (!columns.has("id") || !columns.has("data")) return undefined
  const typeColumn = columns.has("type") ? "type" : null
  const rows = db.all(
    `select id, ${typeColumn ?? "''"} as type, coalesce(time_created, 0) as time_created, data
     from session_message where session_id = ? order by coalesce(seq, time_created, 0), time_created`,
    [sessionID],
  )
  const messages: Record<string, unknown>[] = []
  for (const row of rows) {
    const projected = projectMessage({
      id: String(row.id),
      type: String(row.type ?? ""),
      time_created: Number(row.time_created ?? 0),
      data: row.data,
    })
    if (projected) messages.push(projected)
  }
  return messages
}

function readV1Messages(db: SourceSqlite, session: Record<string, unknown>, sessionID: string): Record<string, unknown>[] | undefined {
  // The v1 transform only exists on the bun runtime; node builds degrade to "not found"
  if (typeof V1Migration.transformSession !== "function") return undefined
  const tables = new Set(
    db.all(`select name from sqlite_master where type = 'table'`).map((row) => String(row.name)),
  )
  if (!tables.has("message") || !tables.has("part")) return undefined
  const messages = db.all(
    `select id, session_id, time_created, time_updated, data from message where session_id = ?`,
    [sessionID],
  ) as V1Migration.SourceMessage[]
  const parts = db.all(
    `select id, message_id, session_id, time_created, time_updated, data from part where session_id = ?`,
    [sessionID],
  ) as V1Migration.SourcePart[]
  const transformed = V1Migration.transformSession({
    session: {
      id: session.id,
      agent: session.agent || null,
      model: session.model ? parseJson(session.model) : null,
    } as Parameters<typeof V1Migration.transformSession>[0]["session"],
    messages,
    parts,
  })
  const projected: Record<string, unknown>[] = []
  for (const message of transformed.messages) {
    const wire = projectMessage({
      id: message.id,
      type: message.type,
      time_created: message.time_created,
      data: message.data,
    })
    if (wire) projected.push(wire)
  }
  return projected
}

/** A stored row is the wire message without its id and type: put them back. */
function projectMessage(row: SourceMessage): Record<string, unknown> | undefined {
  if (!row.id || !row.type) return undefined
  const data = typeof row.data === "string" ? parseJson(row.data) : row.data
  if (!data || typeof data !== "object") return undefined
  const message: Record<string, unknown> = { ...(data as Record<string, unknown>), id: row.id, type: row.type }
  const time = message.time
  const created =
    time && typeof time === "object" && "created" in time && typeof time.created === "number"
      ? time.created
      : row.time_created
  message.time = { ...(typeof time === "object" && time !== null ? (time as Record<string, unknown>) : {}), created }
  return message
}

function projectInfo(session: Record<string, unknown>): Record<string, unknown> {
  const model = parseJson(session.model)
  const normalizedModel =
    model && typeof model === "object" && "providerID" in model && ("id" in model || "modelID" in model)
      ? {
          providerID: String((model as Record<string, unknown>).providerID),
          id: String((model as Record<string, unknown>).id ?? (model as Record<string, unknown>).modelID),
          variant:
            "variant" in (model as Record<string, unknown>) && (model as Record<string, unknown>).variant !== null
              ? String((model as Record<string, unknown>).variant)
              : "default",
        }
      : undefined
  const time: Record<string, number> = {
    created: Number(session.time_created ?? Date.now()),
    updated: Number(session.time_updated ?? session.time_created ?? Date.now()),
  }
  for (const [column, field] of [
    ["time_busy", "busy"],
    ["time_idle", "idle"],
    ["time_viewed", "viewed"],
    ["time_archived", "archived"],
  ] as const) {
    const value = Number(session[column] ?? 0)
    if (value > 0) time[field] = value
  }
  return {
    id: String(session.id),
    ...(session.parent_id ? { parentID: String(session.parent_id) } : {}),
    projectID: Project.ID.global,
    ...(session.agent ? { agent: String(session.agent) } : {}),
    ...(normalizedModel ? { model: normalizedModel } : {}),
    cost: Number(session.cost ?? 0),
    tokens: {
      input: Number(session.tokens_input ?? 0),
      output: Number(session.tokens_output ?? 0),
      reasoning: Number(session.tokens_reasoning ?? 0),
      cache: {
        read: Number(session.tokens_cache_read ?? 0),
        write: Number(session.tokens_cache_write ?? 0),
      },
    },
    time,
    ...(session.title ? { title: String(session.title) } : {}),
    location: { directory: String(session.directory ?? process.cwd()) },
  }
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}
