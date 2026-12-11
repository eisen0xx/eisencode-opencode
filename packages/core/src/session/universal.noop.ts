/**
 * The workerd and plain-node variant of universal sessions: none.
 *
 * Sharing history with an opencode database needs a second SQLite connection
 * beside the app's own, which the Durable Object runtime does not offer. The
 * server (the bun process behind the CLI, desktop and `eisencode serve`) runs
 * the real implementation; this stub keeps the same service shape so the
 * routes and boot code compile unchanged on runtimes without it.
 */

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@eisencode/util/effect/app-node"

export interface Interface {
  readonly initial: Effect.Effect<void>
  readonly run: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@eisencode/UniversalSessions") {}

const layer = Layer.succeed(Service, Service.of({ initial: Effect.void, run: Effect.void }))

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
