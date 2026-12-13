export * as SessionImportOpencode from "./import-opencode.js"

// import-opencode.ts — open a session the plain `opencode` CLI created.
//
// "Link opencode sessions" lists them in the TUI; this service makes one
// OPENABLE by eisencode — without copying it. Opening creates the local
// session row only (marked `opencode_linked`); the message history stays in
// the opencode database and is read live, merged into every view, by
// linked.ts. `eisencode -s <id>` resumes it with full context, and the TUI,
// GUI and desktop clients open it like any other session. New eisencode
// turns are stored locally as the session's continuation.
//
// Reading the opencode store is read-only (see opencode-source.ts); opening
// is idempotent: a session that was already opened opens as-is.

import { sql } from "drizzle-orm"
import { existsSync } from "node:fs"
import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@eisencode/util/effect/app-node"
import { AbsolutePath } from "../schema.js"
import { Session } from "../session.js"
import { Database } from "../database/database.js"
import { SessionTransfer as SessionTransferData } from "@eisencode/schema/session-transfer"
import { SessionTransfer } from "./transfer.js"
import { LINKED_KEY } from "./linked.js"
import { readLinked, readSource, type LinkedSession } from "./opencode-source.js"
import { SessionSchema } from "./schema.js"

export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  "SessionImportOpencode.NotFoundError",
  { sessionID: Schema.String },
) {}

export interface Interface {
  /** Open an opencode session by id (idempotent, no copy) and return its eisencode info. */
  readonly import: (input: { readonly sessionID: string }) => Effect.Effect<Session.Info, NotFoundError>
  /** Sessions in the local opencode store, newest first. */
  readonly linked: (input?: { readonly limit?: number }) => Effect.Effect<ReadonlyArray<LinkedSession>>
}

export class Service extends Context.Service<Service, Interface>()("@eisencode/SessionImportOpencode") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const transfer = yield* SessionTransfer.Service
    const sessions = yield* Session.Service
    const { db } = yield* Database.Service
    return Service.of({
      import: Effect.fn("SessionImportOpencode.import")(function* (input) {
        const source = readSource(input.sessionID)
        if (source === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
        const location = source.directory && existsSync(source.directory) ? source.directory : process.cwd()
        // No copy: the session row is created empty and marked linked; the
        // history stays in the opencode database and linked.ts reads it live.
        const info = {
          ...source.info,
          metadata: {
            ...(typeof source.info.metadata === "object" && source.info.metadata !== null
              ? (source.info.metadata as Record<string, unknown>)
              : {}),
            [LINKED_KEY]: true,
          },
          location: { directory: location },
        }
        const data = Schema.decodeUnknownSync(SessionTransferData.Data)({
          info,
          messages: [],
        })
        const imported = yield* transfer
          .import({
            data,
            location: { directory: AbsolutePath.make(location) },
          })
          .pipe(
            // A session that was already opened opens as-is; opening twice
            // is "give me that session", not a conflict.
            Effect.catchTag("SessionTransfer.ImportConflictError", () =>
              sessions.get(SessionSchema.ID.make(input.sessionID)),
            ),
            // The session vanished between the conflict and the lookup: that is "not found".
            Effect.catchTag("Session.NotFoundError", () => new NotFoundError({ sessionID: input.sessionID })),
          )
        return imported
      }),
      linked: Effect.fn("SessionImportOpencode.linked")(function* (input) {
        // readLinked degrades every failure to an empty list by itself; rows
        // for sessions that were already opened are hidden so every list
        // surface only ever offers openable-but-not-yet-open sessions.
        const linked = readLinked(input?.limit ?? 50)
        if (linked.length === 0) return []
        const existing = new Set(
          (yield* db
            .all<{ id: string }>(sql`select id from session_v2`)
            .pipe(Effect.orDie)).map((row) => row.id),
        )
        return linked.filter((session) => !existing.has(session.id))
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [SessionTransfer.node, Session.node, Database.node],
})
