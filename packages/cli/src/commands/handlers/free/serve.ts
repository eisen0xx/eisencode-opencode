import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { runEngine } from "../../../services/free-engine"

export default Runtime.handler(
  Commands.commands.free.commands.serve,
  (input) =>
    Effect.gen(function* () {
      const args = Option.isSome(input.port) ? ["--port", String(input.port.value)] : []
      if (input.json) args.push("--json")
      return yield* runEngine(["serve", ...args])
    }),
)
