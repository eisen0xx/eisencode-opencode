import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { runEngine } from "../../../services/free-engine"

export default Runtime.handler(
  Commands.commands.free.commands.gui,
  (input) =>
    Effect.gen(function* () {
      const args = Option.isSome(input.port) ? ["--port", String(input.port.value)] : []
      if (input.noOpen) args.push("--no-open")
      return yield* runEngine(["gui", ...args])
    }),
)
