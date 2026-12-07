import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { runEngine } from "../../../services/free-engine"

export default Runtime.handler(
  Commands.commands.free.commands.models,
  Effect.fn("cli.free.models")(function* () {
    return yield* runEngine(["models"])
  }),
)
