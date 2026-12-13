/**
 * Universal sessions were retired in 2.4.22: nothing copies history between
 * the eisencode and opencode databases any more. Linked sessions read
 * opencode history live instead. This stub keeps the module shape in case a
 * runtime resolves it.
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
