/**
 * RETIRED in 2.4.22. Universal sessions copied history both ways between the
 * eisencode and opencode databases; nothing may write to the opencode database
 * any more. Linked sessions (import-opencode.ts + linked.ts) read opencode
 * history live, in place. This file is kept for reference only — nothing loads it.
 *
 * Universal sessions: one conversation history shared by eisencode and opencode.
 *
 * The two apps each keep their own database — eisencode the `session_v2`
 * storage, opencode (1.x) the `session`/`message`/`part` storage — but the row
 * shapes are close enough to translate. This service keeps both files in step
 * while the server runs, so a session stopped in either app resumes in the
 * other with the whole conversation intact:
 *
 * - a session that either app does not have yet is copied across,
 * - messages the other app has not seen are appended (INSERT OR IGNORE, so a
 *   re-sync or a simultaneous write is always safe),
 * - a session handled last by eisencode gets a trailing `[eisencode]` badge in
 *   its title, `[opencode]` when opencode handled it last, on both sides.
 *
 * opencode→eisencode reuses the fork's own V1 transformation (the same code
 * path the one-time V1 migration uses), so parts, tools and reasoning carry
 * over with the app's own decoders rather than a lossy hand mapping.
 *
 * Runtime: the foreign database is opened through `bun:sqlite` with a busy
 * timeout alongside opencode's own process, exactly like `eisen-sync` did;
 * every statement is idempotent, so concurrent writers cannot corrupt either
 * side. The server awaits {@link Interface.initial} before serving — so
 * `eisencode -s <session>` finds the session on the very first request — then
 * forks {@link Interface.run} like `Automation.run`.
 */

import { Context, Effect, Layer, Option, Queue } from "effect"
import { eq, sql } from "drizzle-orm"
import { existsSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import type { Database as SQLiteDatabase } from "bun:sqlite"

import { Database } from "../database/database.js"
import { Project } from "../project.js"
import { SessionMessageTable, SessionTable } from "./sql.js"
import { EventSequenceTable } from "../event/sql.js"
import { Bus } from "../bus.js"
import { transformSession, type SourceMessage, type SourcePart } from "../database/v1-migration.bun.js"
import { makeGlobalNode } from "@eisencode/util/effect/app-node"
import { Global } from "@eisencode/util/global"
import { AbsolutePath } from "../schema.js"
import { SessionSchema } from "./schema.js"
import { SessionMessage } from "./message.js"

export interface Interface {
  /**
   * One both-direction pass before the routes go live, bounded by a timeout so
   * a huge foreign database cannot stall startup: whatever it does not finish,
   * the loop takes over. Failures are logged and swallowed — universal
   * sessions must never keep the server from booting.
   */
  readonly initial: Effect.Effect<void>
  /** Keeps both databases in step while the server runs: on a tick, and at once when a session turn ends. */
  readonly run: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@eisencode/UniversalSessions") {}

/** Interval between background passes, in seconds. */
const intervalSeconds = () => {
  const raw = Number(process.env.EISEN_SYNC_INTERVAL ?? "")
  return Number.isFinite(raw) && raw >= 1 ? raw : 5
}

/** `EISEN_UNIVERSAL_SESSIONS=0` turns the whole feature off. */
const enabled = () =>
  !(process.env.EISEN_UNIVERSAL_SESSIONS === "0" || process.env.EISEN_UNIVERSAL_SESSIONS === "false")

const num = (value: unknown) => {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/** A trailing `[eisencode]` / `[opencode]` badge is stripped before a new one is applied. */
const stripBadge = (title: string | null | undefined) =>
  (title ?? "").replace(/\s*\[(?:eisencode|opencode)\]\s*$/, "").trim()

type ForeignSession = {
  readonly id: string
  readonly directory: string
  readonly slug: string | null
  readonly title: string | null
  readonly version: string | null
  readonly time_created: number | string | null
  readonly time_updated: number | string | null
}

/** Where opencode's database lives: the override the user set, else beside eisencode's own data directory. */
function foreignPath(data: string) {
  const override = process.env.EISEN_OPENCODE_DB || process.env.OPENCODE_DB
  if (override) return override
  // global.data is `<data root>/eisencode`; opencode sits beside it.
  return path.join(path.dirname(data), "opencode", "opencode.db")
}

/** Opens the foreign database for the duration of one pass, WAL-tolerant and with a busy timeout like `eisen-sync`. */
const openForeign = (file: string) =>
  Effect.promise(() => import("bun:sqlite")).pipe(
    Effect.map((sqlite) => {
      const source = new sqlite.Database(file, { strict: true })
      source.run("PRAGMA busy_timeout = 10000")
      return source
    }),
    Effect.option,
  )

function tableNames(source: SQLiteDatabase) {
  return new Set(
    source
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  )
}

/** opencode's v1 storage: `session`/`message`/`part` tables (opencode 1.x). */
function isV1(source: SQLiteDatabase) {
  const names = tableNames(source)
  return names.has("session") && names.has("message") && names.has("part")
}

/**
 * opencode's v2 storage: the same `session_v2`/`session_message`/
 * `session_part` schema eisencode uses (opencode ≥ 2.x). The rows copy
 * across almost verbatim — only the project, workspace and parent links are
 * resolved on the receiving side.
 */
function isV2(source: SQLiteDatabase) {
  const names = tableNames(source)
  return names.has("session_v2") && names.has("session_message") && names.has("session_part")
}

// --- opencode → eisencode ------------------------------------------------------

const importSession = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  project: Project.Interface,
  source: SQLiteDatabase,
  sessionID: string,
) {
  const session = source
    .query<ForeignSession, [string]>(
      "SELECT id, directory, slug, title, version, time_created, time_updated FROM session WHERE id = ?",
    )
    .get(sessionID)
  if (session === null || session === undefined) return 0
  const messages = source
    .query<SourceMessage, [string]>(
      "SELECT id, session_id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created, id",
    )
    .all(session.id) as SourceMessage[]
  const parts = source
    .query<SourcePart, [string]>(
      "SELECT id, message_id, session_id, time_created, time_updated, data FROM part WHERE session_id = ? ORDER BY id",
    )
    .all(session.id) as SourcePart[]
  const row = {
    id: SessionSchema.ID.make(session.id),
    project_id: Project.ID.global,
    workspace_id: null,
    parent_id: null,
    fork_session_id: null,
    fork_boundary: null,
    slug: session.slug || "universal",
    directory: session.directory,
    path: null,
    title: session.title,
    version: session.version || "opencode",
    share_url: null,
    summary_additions: null,
    summary_deletions: null,
    summary_files: null,
    summary_diffs: null,
    metadata: null,
    cost: 0,
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
    revert: null,
    permission: null,
    agent: null,
    model: null,
    time_created: num(session.time_created),
    time_updated: num(session.time_updated),
    time_busy: null,
    time_idle: null,
    time_viewed: null,
    idle_outcome: null,
    time_compacting: null,
    time_archived: null,
    time_suspended: null,
    resume_attempts: 0,
  } satisfies typeof SessionTable.$inferInsert
  const transformed = transformSession({
    session: row as unknown as typeof SessionTable.$inferSelect,
    messages,
    parts,
  })
  return yield* db
    .transaction((tx) =>
      Effect.gen(function* () {
        const sessionID = SessionSchema.ID.make(session.id)
        const existing = yield* tx
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        let copied = 0
        if (existing === undefined) {
          // The directory decides which project's session list the import
          // belongs to; an unresolvable one stays under the global project,
          // like the V1 migration. A hung lookup must not stall the pass.
          const owner = yield* project
            .resolve(AbsolutePath.make(session.directory || path.sep))
            .pipe(Effect.timeoutOption("3 seconds"))
          const resolved = Option.getOrUndefined(owner)
          row.project_id = resolved?.id ?? Project.ID.global
          yield* tx.insert(SessionTable).values(row).onConflictDoNothing().run().pipe(Effect.orDie)
          copied++
        }
        const seen = new Set(
          (
            yield* tx
              .select({ id: SessionMessageTable.id })
              .from(SessionMessageTable)
              .where(eq(SessionMessageTable.session_id, sessionID))
              .all()
              .pipe(Effect.orDie)
          ).map((message) => message.id),
        )
        const latest = yield* tx
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, sessionID))
          .orderBy(sql`${SessionMessageTable.seq} desc`)
          .get()
          .pipe(Effect.orDie)
        let seq = latest?.seq ?? -1
        for (const message of transformed.messages) {
          if (seen.has(message.id as SessionMessage.ID)) continue
          seq++
          yield* tx
            .insert(SessionMessageTable)
            .values({
              id: SessionMessage.ID.make(message.id),
              session_id: sessionID,
              type: message.type,
              seq,
              time_created: message.time_created,
              time_updated: message.time_updated,
              data: sql`${JSON.stringify(message.data)}`,
            })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
          copied++
        }
        if (seq >= 0)
          yield* tx
            .insert(EventSequenceTable)
            .values({ aggregate_id: session.id, seq, owner_id: null })
            .onConflictDoUpdate({
              target: EventSequenceTable.aggregate_id,
              set: { seq: sql`max(${EventSequenceTable.seq}, excluded.seq)`, owner_id: null },
            })
            .run()
            .pipe(Effect.orDie)
        // The session row catches up with the foreign side so the next pass
        // over it is quiet; a fresh import also takes the transformed agent,
        // model and usage totals, exactly like the V1 migration.
        yield* tx
          .update(SessionTable)
          .set({
            time_updated: sql`max(${SessionTable.time_updated}, ${num(session.time_updated)})`,
            ...(existing === undefined ? transformed.session : {}),
          })
          .where(eq(SessionTable.id, sessionID))
          .run()
          .pipe(Effect.orDie)
        return copied
      }),
    )
    .pipe(Effect.orDie)
})

// --- eisencode → opencode ------------------------------------------------------

type StoredMessage = {
  readonly id: string
  readonly type: string
  readonly seq: number
  readonly time_created: number
  readonly time_updated: number
  readonly data: string
}

type StoredPart = {
  readonly message_id: string
  readonly ordinal: number
  readonly type: string
  readonly data: string
}

type Tokens = { readonly input: number; readonly output: number; readonly reasoning: number; readonly cache: { readonly read: number; readonly write: number } }

const isTokens = (value: unknown): value is Tokens =>
  typeof value === "object" &&
  value !== null &&
  ["input", "output", "reasoning"].every((key) => typeof (value as Record<string, unknown>)[key] === "number") &&
  typeof (value as Record<string, { read?: unknown }>).cache === "object" &&
  (value as Record<string, unknown>).cache !== null &&
  typeof (value as { cache: { read?: unknown } }).cache.read === "number" &&
  typeof (value as { cache: { write?: unknown } }).cache.write === "number"

/**
 * A session row on the opencode side needs a project; newer v1 schemas make
 * `session.project_id` NOT NULL. The directory's own project wins, then one
 * rooted at the same worktree, else a stable project is recorded for it —
 * deterministic, so re-syncs reuse it.
 */
function foreignProjectID(source: SQLiteDatabase, directory: string) {
  const viaDirectory = source
    .query<{ project_id: string }, [string]>(
      "SELECT project_id FROM project_directory WHERE directory = ? ORDER BY time_created DESC LIMIT 1",
    )
    .get(directory)
  if (viaDirectory) return viaDirectory.project_id
  const viaWorktree = source
    .query<{ id: string }, [string]>("SELECT id FROM project WHERE worktree = ? ORDER BY time_created DESC LIMIT 1")
    .get(directory)
  if (viaWorktree) return viaWorktree.id
  const now = Date.now()
  const id = createHash("sha1").update(`eisencode:${directory}`).digest("hex")
  source
    .query<void, [string, string, string, string, number, number, string]>(
      "INSERT OR IGNORE INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(id, directory, "none", path.basename(directory) || directory, now, now, "[]")
  source
    .query<void, [string, string, string, string, number]>(
      "INSERT OR IGNORE INTO project_directory (project_id, directory, type, strategy, time_created) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, directory, "primary", "manual", now)
  return id
}

const backfillSession = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  source: SQLiteDatabase,
  session: {
    readonly id: string
    readonly title: string | null
    readonly directory: string
    readonly slug: string
    readonly version: string
    readonly time_created: number
    readonly time_updated: number
    readonly project_id: string
    readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string } | null
  },
) {
  const messages = yield* db.all<StoredMessage>(sql`
    SELECT id, session_id, type, seq, time_created, time_updated, data FROM session_message
    WHERE session_id = ${session.id} AND type IN ('user', 'assistant') ORDER BY seq
  `)
  const parts = yield* db.all<StoredPart>(sql`
    SELECT message_id, ordinal, type, data FROM session_part
    WHERE session_id = ${session.id} ORDER BY message_id, ordinal
  `)
  const partsByMessage = Map.groupBy(parts, (part) => part.message_id)
  // Assistant rows carry the turn's working paths; the project worktree is the
  // best root available, like opencode's own git-rooted rows.
  const root =
    (
      yield* db.get<{ worktree: string | null }>(
        sql`SELECT worktree FROM project WHERE id = ${session.project_id}`,
      )
    )?.worktree || session.directory
  // One foreign transaction per session: a half-written session (messages
  // without their session row) can never be left behind.
  source.run("BEGIN")
  return yield* Effect.gen(function* () {
    const sessionColumns = new Set(
      source
        .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
        .all("session")
        .map((column) => column.name),
    )
    const columns = ["id", "directory", "slug", "title", "version", "time_created", "time_updated"]
    const values: (string | number | null)[] = [
      session.id,
      session.directory || process.cwd(),
      session.slug || "universal",
      session.title ?? "",
      session.version || "eisencode",
      session.time_created,
      session.time_updated || Date.now(),
    ]
    if (sessionColumns.has("project_id")) {
      columns.push("project_id")
      values.push(foreignProjectID(source, session.directory || process.cwd()))
    }
    source
      .query<void, (string | number | null)[]>(
        `INSERT OR IGNORE INTO session (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      )
      .run(...values)
    const seen = new Set(
      source
        .query<{ id: string }, [string]>("SELECT id FROM message WHERE session_id = ?")
        .all(session.id)
        .map((row) => row.id),
    )
    let written = 0
    let previous: string | undefined
    for (const message of messages) {
      if (seen.has(message.id)) {
        previous = message.id
        continue
      }
      let data: Record<string, unknown>
      try {
        data = JSON.parse(message.data) as Record<string, unknown>
      } catch {
        previous = message.id
        continue
      }
      // eisencode keeps assistant content in session_part rows, with a legacy
      // inline variant; both carry across, parts first like the reader merges.
      const inline = Array.isArray(data.content) ? (data.content as ReadonlyArray<Record<string, unknown>>) : []
      const rowParts = (partsByMessage.get(message.id) ?? []).flatMap((part) => {
        try {
          const parsed = JSON.parse(part.data) as Record<string, unknown>
          return parsed.type === "text" ? [parsed] : []
        } catch {
          return []
        }
      })
      const texts =
        message.type === "user"
          ? [String(data.text ?? "")]
          : [...rowParts, ...inline.filter((part) => part.type === "text")].map((part) => String(part.text ?? ""))
      // Message payloads mirror opencode's own rows, so a resumed session finds
      // a model it knows: the last user message's model is the session's
      // current one, assistants carry modelID/providerID at the top level.
      const messageModel = (data.model as { id?: string; providerID?: string; variant?: string } | undefined) ?? undefined
      const agent = (data.agent as string | undefined) ?? "build"
      const payload: Record<string, unknown> =
        message.type === "user"
          ? {
              role: "user",
              time: { created: message.time_created },
              agent,
              ...(session.model || messageModel
                ? {
                    model: {
                      providerID: session.model?.providerID ?? messageModel?.providerID,
                      modelID: session.model?.id ?? messageModel?.id,
                    },
                  }
                : {}),
              summary: { diffs: [] },
            }
          : {
              role: "assistant",
              mode: agent,
              agent,
              ...(previous !== undefined ? { parentID: previous } : {}),
              ...(messageModel?.id && messageModel.providerID
                ? { modelID: messageModel.id, providerID: messageModel.providerID }
                : {}),
              path: { cwd: session.directory, root },
              ...(typeof data.cost === "number" ? { cost: data.cost } : {}),
              ...(isTokens(data.tokens)
                ? {
                    tokens: {
                      total: data.tokens.input + data.tokens.output + data.tokens.reasoning + data.tokens.cache.read + data.tokens.cache.write,
                      ...data.tokens,
                    },
                  }
                : {}),
              ...(typeof data.finish === "string" && data.finish ? { finish: data.finish } : {}),
              time: {
                created: message.time_created,
                ...(typeof (data.time as { completed?: unknown } | undefined)?.completed === "number"
                  ? { completed: (data.time as { completed: number }).completed }
                  : {}),
              },
            }
      source
        .query<void, [string, string, number, number, string]>(
          "INSERT OR IGNORE INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
        )
        .run(message.id, session.id, message.time_created, message.time_updated, JSON.stringify(payload))
      written++
      const text = texts.filter(Boolean).join("\n")
      if (text)
        source
          .query<void, [string, string, string, number, number, string]>(
            "INSERT OR IGNORE INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            `prt_${crypto.randomUUID().replaceAll("-", "")}`,
            message.id,
            session.id,
            message.time_created,
            message.time_updated,
            JSON.stringify({ type: "text", text }),
          )
      previous = message.id
    }
    // Converge the foreign row on this side's clock so a settled session stops re-syncing.
    const latest = messages.reduce((max, message) => Math.max(max, message.time_updated), session.time_updated)
    source.query<void, [number, string]>("UPDATE session SET time_updated = max(time_updated, ?) WHERE id = ?").run(
      Math.max(latest, session.time_updated),
      session.id,
    )
    // opencode's event_sequence counts the session's messages; its v1 message
    // table has no seq column of its own.
    const top = num(
      source.query<{ value: number | null }, [string]>("SELECT COUNT(*) AS value FROM message WHERE session_id = ?").get(session.id)?.value,
    )
    source.query<void, [string, number]>("INSERT OR IGNORE INTO event_sequence (aggregate_id, seq) VALUES (?, ?)").run(session.id, top)
    source
      .query<void, [number, string]>("UPDATE event_sequence SET seq = max(seq, ?) WHERE aggregate_id = ?")
      .run(top, session.id)
    source.run("COMMIT")
    return written
  }).pipe(
    Effect.ensuring(Effect.sync(() => {
      if (source.inTransaction) source.run("ROLLBACK")
    })),
  )
})

// --- v2 ⇄ v2 (opencode ≥ 2.x shares eisencode's own storage) --------------------

type Row = Record<string, unknown>

const str = (value: unknown) => (value === null || value === undefined ? null : String(value))

/** One v2 message row, raw column values; JSON columns arrive as text. */
type V2Message = Row
type V2Part = Row

/** opencode (v2) → eisencode: rows copy verbatim through the fork's own tables. */
const importV2Session = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  project: Project.Interface,
  source: SQLiteDatabase,
  sessionID: string,
) {
  const src = source.query<Row, [string]>("SELECT * FROM session_v2 WHERE id = ?").get(sessionID)
  if (src === null || src === undefined) return 0
  const messages = source
    .query<V2Message, [string]>("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq, time_created, id")
    .all(sessionID)
  const parts = source
    .query<V2Part, [string]>("SELECT * FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal")
    .all(sessionID)
  return yield* db
    .transaction((tx) =>
      Effect.gen(function* () {
        const id = SessionSchema.ID.make(sessionID)
        const existing = yield* tx
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.id, id))
          .get()
          .pipe(Effect.orDie)
        if (existing !== undefined) return 0
        // The directory decides which project's session list the import
        // belongs to; an unresolvable one stays under the global project.
        const owner = yield* project
          .resolve(AbsolutePath.make(String(src.directory ?? "") || path.sep))
          .pipe(Effect.timeoutOption("3 seconds"))
        const resolved = Option.getOrUndefined(owner)
        const parent =
          src.parent_id === null || src.parent_id === undefined
            ? null
            : yield* tx
                .select({ id: SessionTable.id })
                .from(SessionTable)
                .where(eq(SessionTable.id, SessionSchema.ID.make(String(src.parent_id))))
                .get()
                .pipe(Effect.orDie)
        // The rows are the same schema as ours; every value binds as a
        // parameter, json columns as their stored text.
        yield* tx.run(sql`
          INSERT OR IGNORE INTO session_v2 (
            id, project_id, workspace_id, parent_id, fork_session_id, fork_boundary, slug, directory, path, title,
            version, share_url, summary_additions, summary_deletions, summary_files, summary_diffs, metadata, cost,
            tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, revert, permission,
            agent, model, time_created, time_updated, time_busy, time_idle, time_viewed, idle_outcome,
            time_compacting, time_archived, time_suspended, resume_attempts
          ) VALUES (
            ${sessionID}, ${resolved?.id ?? Project.ID.global}, ${null}, ${parent?.id ?? null}, ${str(src.fork_session_id)},
            ${str(src.fork_boundary)}, ${String(src.slug ?? "universal")}, ${String(src.directory ?? "")}, ${str(src.path)},
            ${str(src.title)}, ${String(src.version ?? "opencode")}, ${str(src.share_url)},
            ${src.summary_additions === null || src.summary_additions === undefined ? null : num(src.summary_additions)},
            ${src.summary_deletions === null || src.summary_deletions === undefined ? null : num(src.summary_deletions)},
            ${src.summary_files === null || src.summary_files === undefined ? null : num(src.summary_files)},
            ${str(src.summary_diffs)}, ${str(src.metadata)}, ${num(src.cost)}, ${num(src.tokens_input)},
            ${num(src.tokens_output)}, ${num(src.tokens_reasoning)}, ${num(src.tokens_cache_read)},
            ${num(src.tokens_cache_write)}, ${str(src.revert)}, ${str(src.permission)}, ${str(src.agent)},
            ${str(src.model)}, ${num(src.time_created)}, ${num(src.time_updated)},
            ${src.time_busy === null || src.time_busy === undefined ? null : num(src.time_busy)},
            ${src.time_idle === null || src.time_idle === undefined ? null : num(src.time_idle)},
            ${src.time_viewed === null || src.time_viewed === undefined ? null : num(src.time_viewed)},
            ${str(src.idle_outcome)},
            ${src.time_compacting === null || src.time_compacting === undefined ? null : num(src.time_compacting)},
            ${src.time_archived === null || src.time_archived === undefined ? null : num(src.time_archived)},
            ${null}, ${0}
          )
        `).pipe(Effect.orDie)
        const seen = new Set(
          (
            yield* tx
              .select({ id: SessionMessageTable.id })
              .from(SessionMessageTable)
              .where(eq(SessionMessageTable.session_id, id))
              .all()
              .pipe(Effect.orDie)
          ).map((message) => message.id),
        )
        const latest = yield* tx
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, id))
          .orderBy(sql`${SessionMessageTable.seq} desc`)
          .get()
          .pipe(Effect.orDie)
        let seq = latest?.seq ?? -1
        const rows: Array<{ id: string; type: string; seq: number; created: number; updated: number; data: string }> = []
        for (const message of messages) {
          if (seen.has(message.id as SessionMessage.ID)) continue
          seq++
          rows.push({
            id: String(message.id),
            type: String(message.type),
            seq,
            created: num(message.time_created),
            updated: num(message.time_updated),
            data: String(message.data),
          })
        }
        for (let index = 0; index < rows.length; index += 100) {
          const batch = rows.slice(index, index + 100)
          yield* tx.run(sql`
            INSERT OR IGNORE INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES
            ${sql.join(
              batch.map((row) => sql`(${row.id}, ${sessionID}, ${row.type}, ${row.seq}, ${row.created}, ${row.updated}, ${row.data})`),
              sql`, `,
            )}
          `).pipe(Effect.orDie)
        }
        const copied = new Set(rows.map((row) => row.id))
        const partRows = parts.filter((part) => copied.has(String(part.message_id)))
        for (let index = 0; index < partRows.length; index += 100) {
          const batch = partRows.slice(index, index + 100)
          yield* tx.run(sql`
            INSERT OR IGNORE INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES
            ${sql.join(
              batch.map(
                (part) =>
                  sql`(${String(part.message_id)}, ${sessionID}, ${num(part.ordinal)}, ${String(part.type)}, ${str(part.call_id)}, ${num(part.time_created)}, ${num(part.time_updated)}, ${String(part.data)})`,
              ),
              sql`, `,
            )}
          `).pipe(Effect.orDie)
        }
        if (seq >= 0)
          yield* tx
            .insert(EventSequenceTable)
            .values({ aggregate_id: sessionID, seq, owner_id: null })
            .onConflictDoUpdate({
              target: EventSequenceTable.aggregate_id,
              set: { seq: sql`max(${EventSequenceTable.seq}, excluded.seq)`, owner_id: null },
            })
            .run()
            .pipe(Effect.orDie)
        // Catch up with the foreign row so the next pass over it is quiet.
        yield* tx
          .update(SessionTable)
          .set({ time_updated: sql`max(${SessionTable.time_updated}, ${num(src.time_updated)})` })
          .where(eq(SessionTable.id, id))
          .run()
          .pipe(Effect.orDie)
        return 1 + rows.length
      }),
    )
    .pipe(Effect.orDie)
})

/** eisencode → opencode (v2): the same rows, written with plain statements. */
const backfillV2Session = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  source: SQLiteDatabase,
  sessionID: string,
) {
  const sessions = yield* db.all<Row>(sql`SELECT * FROM session_v2 WHERE id = ${sessionID}`)
  const src = sessions[0]
  if (src === undefined) return 0
  const messages = yield* db.all<V2Message>(
    sql`SELECT * FROM session_message WHERE session_id = ${sessionID} ORDER BY seq, time_created, id`,
  )
  const parts = yield* db.all<V2Part>(
    sql`SELECT * FROM session_part WHERE session_id = ${sessionID} ORDER BY message_id, ordinal`,
  )
  source.run("BEGIN")
  return yield* Effect.gen(function* () {
    const columns = new Set(
      source
        .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
        .all("session_v2")
        .map((column) => column.name),
    )
    const existing = source.query<{ id: string }, [string]>("SELECT id FROM session_v2 WHERE id = ?").get(sessionID)
    if (existing === null || existing === undefined) {
      const projectID = foreignProjectID(source, String(src.directory ?? "") || path.sep)
      const parent =
        src.parent_id === null || src.parent_id === undefined
          ? null
          : source.query<{ id: string }, [string]>("SELECT id FROM session_v2 WHERE id = ?").get(String(src.parent_id))?.id ?? null
      const values: Record<string, string | number | null> = {
        id: sessionID,
        project_id: projectID,
        workspace_id: null,
        parent_id: parent,
        fork_session_id: str(src.fork_session_id),
        slug: String(src.slug ?? "universal"),
        directory: String(src.directory ?? ""),
        path: str(src.path),
        title: str(src.title),
        version: String(src.version ?? "eisencode"),
        share_url: str(src.share_url),
        summary_additions: src.summary_additions === null || src.summary_additions === undefined ? null : num(src.summary_additions),
        summary_deletions: src.summary_deletions === null || src.summary_deletions === undefined ? null : num(src.summary_deletions),
        summary_files: src.summary_files === null || src.summary_files === undefined ? null : num(src.summary_files),
        summary_diffs: str(src.summary_diffs),
        metadata: str(src.metadata),
        cost: num(src.cost),
        tokens_input: num(src.tokens_input),
        tokens_output: num(src.tokens_output),
        tokens_reasoning: num(src.tokens_reasoning),
        tokens_cache_read: num(src.tokens_cache_read),
        tokens_cache_write: num(src.tokens_cache_write),
        revert: str(src.revert),
        permission: str(src.permission),
        agent: str(src.agent),
        model: str(src.model),
        time_created: num(src.time_created),
        time_updated: num(src.time_updated),
        time_compacting: src.time_compacting === null || src.time_compacting === undefined ? null : num(src.time_compacting),
        time_archived: src.time_archived === null || src.time_archived === undefined ? null : num(src.time_archived),
      }
      const writable = Object.entries(values).filter(([column]) => columns.has(column))
      source
        .query<void, (string | number | null)[]>(
          `INSERT OR IGNORE INTO session_v2 (${writable.map(([column]) => `"${column}"`).join(", ")}) VALUES (${writable.map(() => "?").join(", ")})`,
        )
        .run(...writable.map(([, value]) => value))
    }
    const seen = new Set(
      source
        .query<{ id: string }, [string]>("SELECT id FROM session_message WHERE session_id = ?")
        .all(sessionID)
        .map((row) => row.id),
    )
    let seq = num(
      source
        .query<{ value: number | null }, [string]>("SELECT max(seq) AS value FROM session_message WHERE session_id = ?")
        .get(sessionID)?.value,
    )
    let written = 0
    const copied: string[] = []
    for (const message of messages) {
      const id = String(message.id)
      if (seen.has(id)) continue
      seq++
      source
        .query<void, [string, string, string, number, number, number, string]>(
          "INSERT OR IGNORE INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          sessionID,
          String(message.type),
          seq,
          num(message.time_created),
          num(message.time_updated),
          String(message.data),
        )
      copied.push(id)
      written++
    }
    for (const part of parts) {
      if (!copied.includes(String(part.message_id))) continue
      source
        .query<void, [string, string, number, string, string | null, number, number, string]>(
          "INSERT OR IGNORE INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          String(part.message_id),
          sessionID,
          num(part.ordinal),
          String(part.type),
          str(part.call_id),
          num(part.time_created),
          num(part.time_updated),
          String(part.data),
        )
    }
    if (seq >= 0) {
      source
        .query<void, [string, number]>("INSERT OR IGNORE INTO event_sequence (aggregate_id, seq) VALUES (?, ?)")
        .run(sessionID, seq)
      source
        .query<void, [number, string]>("UPDATE event_sequence SET seq = max(seq, ?) WHERE aggregate_id = ?")
        .run(seq, sessionID)
    }
    source.query<void, [number, string]>("UPDATE session_v2 SET time_updated = max(time_updated, ?) WHERE id = ?").run(
      Math.max(num(src.time_updated), messages.reduce((max, message) => Math.max(max, num(message.time_updated)), 0)),
      sessionID,
    )
    source.run("COMMIT")
    return written
  }).pipe(
    Effect.ensuring(Effect.sync(() => {
      if (source.inTransaction) source.run("ROLLBACK")
    })),
  )
})

// --- indicators ------------------------------------------------------------------

const applyIndicators = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  source: SQLiteDatabase,
  shared: ReadonlyArray<string>,
  foreignSessions: "session" | "session_v2",
  foreignMessages: "message" | "session_message",
) {
  for (const id of shared) {
    const row = yield* db
      .select({ title: SessionTable.title })
      .from(SessionTable)
      .where(eq(SessionTable.id, SessionSchema.ID.make(id)))
      .get()
      .pipe(Effect.orDie)
    if (row === undefined) continue
    const foreign = source
      .query<{ title: string | null }, [string]>(`SELECT title FROM ${foreignSessions} WHERE id = ?`)
      .get(id)
    if (foreign === null || foreign === undefined) continue
    const eLatest = num(
      (
        yield* db.get<{ value: number | null }>(
          sql`SELECT max(time_updated) AS value FROM session_message WHERE session_id = ${id}`,
        )
      )?.value,
    )
    const oLatest = num(
      source
        .query<{ value: number | null }, [string]>(`SELECT max(time_updated) AS value FROM ${foreignMessages} WHERE session_id = ?`)
        .get(id)?.value,
    )
    const badge = eLatest >= oLatest ? "[eisencode]" : "[opencode]"
    const want = `${stripBadge(row.title)} ${badge}`.trim()
    if (row.title !== want)
      yield* db
        .update(SessionTable)
        .set({ title: want })
        .where(eq(SessionTable.id, SessionSchema.ID.make(id)))
        .run()
        .pipe(Effect.orDie)
    if (foreign.title !== want)
      source.query<void, [string, string]>(`UPDATE ${foreignSessions} SET title = ? WHERE id = ?`).run(want, id)
  }
})

// --- one pass -----------------------------------------------------------------------

type SideRow = { readonly id: string; readonly time_updated: number | string | null }

const pass = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  project: Project.Interface,
  data: string,
) {
  const file = foreignPath(data)
  if (!existsSync(file)) return
  const opened = yield* openForeign(file)
  if (Option.isNone(opened)) return
  const source = opened.value
  try {
    // opencode ≥ 2.x shares eisencode's own v2 schema; 1.x uses the v1 one.
    const v2 = isV2(source)
    if (!v2 && !isV1(source)) {
      yield* Effect.logWarning("universal sessions: not an opencode database, skipping", { file })
      return
    }
    const sessionsTable = v2 ? "session_v2" : "session"
    const eRows = yield* db.all<SideRow>(sql`SELECT id, time_updated FROM session_v2`)
    const oRows = source.query<SideRow, []>(`SELECT id, time_updated FROM ${sessionsTable}`).all()
    const eMap = new Map(eRows.map((row) => [row.id, num(row.time_updated)]))
    const oMap = new Map(oRows.map((row) => [row.id, num(row.time_updated)]))
    let imported = 0
    for (const [id, updated] of oMap) {
      if ((eMap.get(id) ?? -Infinity) >= updated) continue
      const copied = v2
        ? yield* importV2Session(db, project, source, id)
        : yield* importSession(db, project, source, id)
      if (copied > 0) imported++
    }
    let backfilled = 0
    for (const [id, updated] of eMap) {
      if ((oMap.get(id) ?? -Infinity) >= updated) continue
      if (v2) {
        const written = yield* backfillV2Session(db, source, id)
        if (written > 0) backfilled++
        continue
      }
      const session = yield* db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, SessionSchema.ID.make(id)))
        .get()
        .pipe(Effect.orDie)
      if (session === undefined) continue
      const written = yield* backfillSession(db, source, {
        id: session.id,
        title: session.title ?? null,
        directory: session.directory,
        slug: session.slug,
        version: session.version,
        time_created: session.time_created,
        time_updated: session.time_updated,
        project_id: session.project_id,
        model: session.model ?? null,
      })
      if (written > 0) backfilled++
    }
    if (imported + backfilled > 0)
      yield* Effect.logDebug("universal sessions synced", { imported, backfilled, schema: v2 ? "v2" : "v1" })
    yield* applyIndicators(
      db,
      source,
      [...eMap.keys()].filter((id) => oMap.has(id)),
      sessionsTable,
      v2 ? "session_message" : "message",
    )
  } finally {
    source.close()
  }
})

// --- service --------------------------------------------------------------------------

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    if (!enabled()) return Service.of({ initial: Effect.void, run: Effect.void })
    const db = (yield* Database.Service).db
    const global = yield* Global.Service
    const bus = yield* Bus.Service
    const project = yield* Project.Service

    const one = pass(db, project, global.data).pipe(
      Effect.catchCause((cause) => Effect.logWarning("universal sessions pass failed", { cause })),
    )
    const initial = one.pipe(
      Effect.timeout(`${Math.max(intervalSeconds() * 6, 30)} seconds`),
      Effect.catchCause((cause) =>
        Effect.logWarning("universal sessions initial pass did not finish", { cause }),
      ),
      Effect.asVoid,
    )
    // A finished turn means new messages this side: push them across at once
    // instead of waiting out the interval; the sliding queue collapses a burst.
    const wake = yield* Queue.sliding<void>(1)
    const unsubscribe = yield* bus.listen((event) =>
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted"
        ? Queue.offer(wake, void 0)
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    const run = Effect.gen(function* () {
      while (true) {
        yield* Effect.raceFirst(
          Effect.sleep(`${intervalSeconds()} seconds`),
          Queue.take(wake).pipe(Effect.andThen(Effect.sleep("500 millis"))),
        )
        yield* one
      }
    }).pipe(Effect.catchCause((cause) => Effect.logError("universal sessions loop stopped", { cause })))
    return Service.of({ initial, run })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Global.node, Bus.node, Project.node],
})
