export * as SessionLinked from "./linked.js"

// linked.ts — live-linked opencode sessions.
//
// A linked session's history stays in the opencode database: eisencode stores
// only the session row (created without messages the moment the session is
// first opened) and its own continuation messages. Every read — the runner's
// context and the clients' message lists — merges the foreign rows into the
// result in memory, so the history is used from where it lives and never
// copied. Nothing is ever written back to the opencode database.
//
// The `opencode_linked` marker on the session row's metadata is what makes a
// session linked; plain sessions never touch this path. Further sources
// (Claude Code, Codex) would follow the same shape: a read-only reader
// beside `readSource`, its own marker key, and the same merge.

import { asc, eq } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Database } from "../database/database.js"
import { readSource } from "./opencode-source.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable, SessionTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]
type Row = typeof SessionMessageTable.$inferSelect

// Mirrors transfer.ts's isSettled: the history a linked session serves is its
// settled prefix, exactly what an import would have stored. transfer.ts is not
// imported here — this module must stay out of the session service graph.
function isSettled(message: SessionMessage.Info) {
  if (message.type === "assistant") return message.time.completed !== undefined
  if (message.type === "shell" || message.type === "compaction") return message.status !== "running"
  return true
}

/** The session-metadata key that marks a session as live-linked to the opencode store. */
export const LINKED_KEY = "opencode_linked"

/** A session is linked when its row carries the marker; old copies made before the marker stay plain sessions. */
export const isLinked = (metadata: unknown): boolean =>
  typeof metadata === "object" &&
  metadata !== null &&
  (metadata as Record<string, unknown>)[LINKED_KEY] === true

// The foreign rows are read the moment a linked session is opened; the settled
// wire messages are projected onto stored-row shape the same way an import
// would, except nothing is inserted — the rows exist only in this read.
export const foreignRows = Effect.fn("SessionLinked.foreignRows")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ metadata: SessionTable.metadata })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!isLinked(row?.metadata)) return undefined
  const source = readSource(sessionID)
  if (source === undefined) return [] as Row[]
  const encode = Schema.encodeSync(SessionMessage.Info)
  const rows: Row[] = []
  for (const message of source.messages) {
    try {
      const decoded = Schema.decodeUnknownSync(SessionMessage.Info)(message)
      if (!isSettled(decoded)) continue
      const encoded = encode(decoded)
      const { id: _id, type, ...data } = encoded
      const created = DateTime.toEpochMillis(decoded.time.created)
      rows.push({
        id: decoded.id,
        session_id: sessionID,
        type,
        seq: rows.length + 1,
        time_created: created,
        // The wire time carries no `updated`; the transcript orders by sequence.
        time_updated: created,
        data,
      })
    } catch {
      // A foreign row that no longer decodes is skipped, not fatal: linking must
      // never break the server (the same rule the reader follows).
    }
  }
  return rows
})

// The foreign history and the local continuation share one sequence space:
// foreign rows keep 1..F, the continuation's rows move up by F, so every
// consumer — cursors, compaction windows, the runner's replay — sees one
// ascending transcript.
const resequed = (foreign: readonly Row[], own: readonly Row[]): Row[] => [
  ...foreign,
  ...own.map((row) => ({ ...row, seq: foreign.length + row.seq })),
]

/**
 * Own rows with the foreign history merged in front. Plain sessions (no marker)
 * pass through unchanged; a compacted linked session drops the foreign rows the
 * way the compaction already summarized them.
 */
export const merge = Effect.fn("SessionLinked.merge")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  own: readonly Row[],
  options?: { readonly dropForeign?: boolean },
) {
  if (options?.dropForeign) {
    // A compaction already summarized everything before it, the foreign
    // history included: the caller's own rows are the whole transcript.
    return [...own]
  }
  const foreign = yield* foreignRows(db, sessionID)
  if (foreign === undefined) return [...own]
  return resequed(foreign, own)
})

export interface Input {
  readonly sessionID: SessionSchema.ID
  readonly type?: SessionMessage.Type
  readonly order?: "asc" | "desc"
  readonly direction?: "next" | "previous"
  readonly limit?: number
  readonly cursor?: { readonly id: SessionMessage.ID }
}

/**
 * The message-list read for a linked session, in memory: foreign history plus
 * the local continuation, one sequence space, the same cursor/order/limit
 * contract the stored query honours. Returns undefined for plain sessions, so
 * callers keep their own path.
 */
export const read = Effect.fn("SessionLinked.read")(function* (db: DatabaseService, input: Input) {
  const foreign = yield* foreignRows(db, input.sessionID)
  if (foreign === undefined) return undefined
  const own = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, input.sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const merged = resequed(foreign, own)
  const filtered = input.type === undefined ? merged : merged.filter((row) => row.type === input.type)
  const requestedOrder = input.order ?? "desc"
  const direction = input.direction ?? "next"
  const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
  const anchor = input.cursor ? filtered.find((row) => row.id === input.cursor?.id)?.seq : undefined
  if (input.cursor && anchor === undefined) return []
  const windowed =
    anchor === undefined
      ? filtered
      : filtered.filter((row) => (order === "asc" ? row.seq > anchor : row.seq < anchor))
  const sorted = order === "asc" ? [...windowed] : windowed.toReversed()
  const limited = input.limit === undefined ? sorted : sorted.slice(0, input.limit)
  return direction === "previous" ? limited.toReversed() : limited
})
