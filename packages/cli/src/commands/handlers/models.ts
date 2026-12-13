import { Eisencode } from "@eisencode/client"
import { Service } from "@eisencode/client/effect/service"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { waitForPlugins } from "../../services/plugin-startup"

// Always listable without a credential: the eisen house series and the
// upstream opencode provider, whose gateway serves its *-free models
// anonymously (an OpenCode key, when set, still unlocks the paid ones).
const HOUSE_PROVIDERS = new Set(["eisen", "eisencode", "eisencode-go", "opencode"])

export default Runtime.handler(
  Commands.commands.models,
  Effect.fn("cli.models")(function* (input) {
    const server = yield* ServerConnection.resolve()
    const client = Eisencode.make({
      baseUrl: server.endpoint.url,
      headers: Service.headers(server.endpoint),
    })
    yield* waitForPlugins(client, process.cwd())
    const location = { directory: process.cwd() }
    const response = yield* Effect.promise(() => client.model.list({ location }))
    let models = response.data
    if (!input.all) {
      // Only what the user can actually run: the eisen house series, the free
      // house tier, and providers whose integration holds a credential. The
      // rest of the catalog stays reachable with --all.
      const [providers, integrations] = yield* Effect.all([
        Effect.promise(() => client.provider.list({ location })),
        Effect.promise(() => client.integration.list({ location })),
      ])
      const credentialed = new Set(
        integrations.data
          // Any connection counts: a stored credential or an env key the user set.
          .filter((integration) => integration.connections.length > 0)
          .map((integration) => integration.id),
      )
      const providerIntegration = new Map(
        providers.data.map((provider) => [provider.id, provider.integrationID ?? provider.id]),
      )
      const usable = (providerID: string) =>
        HOUSE_PROVIDERS.has(providerID) || credentialed.has(providerIntegration.get(providerID) ?? providerID)
      models = models.filter((model) => usable(model.providerID))
    }
    const lines = models
      .map((model) => `${model.providerID}/${model.id}`)
      .toSorted((a, b) => a.localeCompare(b))
    if (lines.length === 0) return
    // Write in chunks with callback backpressure. A single ~1 MB write to a
    // pipe can raise EAGAIN on macOS (ENOBUFS) once it exceeds the buffer,
    // which killed `eisencode models` mid-catalog in CI (tee: stdout:
    // Resource temporarily unavailable).
    yield* Effect.forEach(
      lines.map((m) => m + EOL),
      (line) =>
        Effect.tryPromise(
          () =>
            new Promise<void>((resolve, reject) =>
              process.stdout.write(line, (error) => (error ? reject(error) : resolve())),
            ),
        ),
      { discard: true },
    )
  }),
)
