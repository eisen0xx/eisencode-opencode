import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { runEngine } from "../../../services/free-engine"

export default Runtime.handler(
  Commands.commands.free.commands.chat,
  (input) =>
    Effect.gen(function* () {
      const args = Option.isSome(input.model) ? ["-m", input.model.value] : []
      return yield* runEngine(["chat", ...args])
    }),
)
