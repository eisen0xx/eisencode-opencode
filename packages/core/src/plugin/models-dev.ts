import { define } from "@eisencode/plugin/effect/plugin"
import { Event } from "@eisencode/schema/config"
import { Integration } from "@eisencode/schema/integration"
import { Provider } from "@eisencode/schema/provider"
import { Effect, Stream } from "effect"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { ConfigMigrateV1 } from "../v1/config/migrate.js"
import { ModelsDev } from "../models-dev.js"

// These catalog entries require inference profiles on Bedrock Runtime.
// Opus/Sonnet 4.6 and Opus 5.5 support in-region calls in eu-west-2 and must remain available.
const BEDROCK_PROFILE_ONLY_IDS = [
  "amazon.nova-2-lite-v1:0",
  "anthropic.claude-fable-5",
  "anthropic.claude-fable-5-1",
  "anthropic.claude-haiku-4-5-20251001-v1:0",
  "anthropic.claude-haiku-5-5",
  "anthropic.claude-opus-4-1-20250805-v1:0",
  "anthropic.claude-opus-4-5-20251101-v1:0",
  "anthropic.claude-opus-4-7",
  "anthropic.claude-opus-4-8",
  "anthropic.claude-opus-5",
  "anthropic.claude-sonnet-4-5-20250929-v1:0",
  "anthropic.claude-sonnet-5",
  "anthropic.claude-sonnet-5-5",
  "deepseek.r1-v1:0",
  "meta.llama4-maverick-17b-instruct-v1:0",
  "meta.llama4-scout-17b-instruct-v1:0",
  "mistral.pixtral-large-2502-v1:0",
  "writer.palmyra-x4-v1:0",
  "writer.palmyra-x5-v1:0",
]

export const ModelsDevPlugin = define({
  id: "eisencode.models.dev",
  effect: Effect.fn(function* (ctx) {
    const modelsDev = yield* ModelsDev.Service
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const flags = yield* Flag.Service
    const get = Effect.flatMap(config.entries(), (entries) => {
      const resolved = flags.resolve(entries)
      return modelsDev.get(resolved.recommended_api.enabled, resolved.model_speeds.enabled)
    })
    // Filtering and definition indexes are shared across Locations. Only Model materialization
    // makes mutable copies, after provider configuration and access have been resolved.
    const loaded = { data: snapshots(yield* get) }
    yield* ctx.integration.transform((integrations) => {
      for (const provider of loaded.data) {
        if (provider.environment.length === 0) continue
        const integrationID = provider.info.id
        integrations.update(integrationID, (integration) => (integration.name = provider.info.name))
        integrations.method.update({
          integrationID,
          method: { type: "key" },
        })
        integrations.method.update({
          integrationID,
          method: {
            type: "env",
            // Every listed variable is treated as a key; plugins override providers that also list setup values.
            names: [...provider.environment],
          },
        })
      }
    })
    yield* ctx.provider.transform((providers) => {
      for (const provider of loaded.data) {
        providers.add({
          info: { ...provider.info, integrationID: Integration.ID.make(provider.info.id) },
          models: provider.models,
        })
      }
    })
    const apply = (data: readonly ModelsDev.Snapshot[]) => {
      const latest = snapshots(data)
      if (latest === loaded.data) return Effect.void
      loaded.data = latest
      return ctx.integration.reload().pipe(Effect.andThen(ctx.provider.reload()))
    }
    yield* bus.subscribe([ModelsDev.Event.Refreshed, Event.Updated]).pipe(
      Stream.runForEach(() => get.pipe(Effect.flatMap(apply))),
      Effect.forkScoped({ startImmediately: true }),
    )
    // A refresh that landed between the initial read and the subscription above published
    // Refreshed to nobody here. On a cold cache that read served the bundled snapshot, so
    // re-read now instead of waiting for the next TTL refresh.
    yield* get.pipe(Effect.flatMap(apply))
  }),
})

const prepared = new WeakMap<readonly ModelsDev.Snapshot[], readonly ModelsDev.Snapshot[]>()

function snapshots(data: readonly ModelsDev.Snapshot[]) {
  const cached = prepared.get(data)
  if (cached) return cached
  const result = data
    .filter(
      // eisencode: the eisen house series leads. The ex-upstream free-tier providers are
      // replaced by eisen and must never surface; every other provider stays configurable.
      (provider) =>
        provider.info.id !== "eisencode" &&
        provider.info.id !== "eisencode-go" &&
        // Legacy aliases retired by v2 config ("azure-cognitive-services", "google-vertex-anthropic")
        // resolve to their canonical provider; the catalog only carries canonical ids.
        ConfigMigrateV1.providerID(provider.info.id) === provider.info.id,
    )
    .map((provider) => ({
      ...provider,
      // eisencode: the upstream opencode free tier runs keyless. Its gateway
      // serves the *-free models anonymously, so the provider is activated by
      // default — the model resolver then falls back to anonymous auth when
      // no OPENCODE_API_KEY credential exists. Setting that key still
      // authenticates the paid models, exactly like upstream.
      info:
        provider.info.id === "opencode"
          ? { ...provider.info, activation: "enabled" as const }
          : provider.info,
      models: provider.models.filter(
        (model) =>
          model.status !== "deprecated" &&
          // Non-chat models are kept for lookups; the Model service never offers them for sessions.
          ((model.type ?? "chat") !== "chat" || Model.supportsText(model)) &&
          !(
            provider.info.id === Provider.ID.amazonBedrock &&
            BEDROCK_PROFILE_ONLY_IDS.includes(model.modelID ?? model.id)
          ),
      ),
    }))
  prepared.set(data, result)
  return result
}
