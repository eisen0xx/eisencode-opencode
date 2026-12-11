import { Database } from "@eisencode/core/database/database"
import { V1Migration } from "@eisencode/core/database/v1-migration"
import { App } from "@eisencode/core/app"
import { CodeModeApi } from "@eisencode/core/codemode/api"
import { LayerNode } from "@eisencode/util/effect/layer-node"
import { Node } from "@eisencode/util/effect/app-node"
import { fetchLayer, httpClient, httpFetch } from "@eisencode/util/effect/app-node-platform"
import { AppNodeBuilder } from "@eisencode/core/effect/app-node-builder"
import { Bus } from "@eisencode/core/bus"
import { EventLogger } from "@eisencode/core/event-logger"
import { FileSystemSearch } from "@eisencode/core/filesystem/search"
import { Credential } from "@eisencode/core/credential"
import { Config } from "@eisencode/core/config"
import { PermissionSaved } from "@eisencode/core/permission/saved"
import { PtyTicket } from "@eisencode/core/pty/ticket"
import { PersistentPty } from "@eisencode/core/persistent-pty"
import { Project } from "@eisencode/core/project"
import { BlobStore } from "@eisencode/core/blob-store"
import { VideoGeneration } from "@eisencode/core/video-generation"
import { Worktree } from "@eisencode/core/worktree"
import { Session } from "@eisencode/core/session"
import { Instance } from "@eisencode/core/instance/service"
import { SessionTransfer } from "@eisencode/core/session/transfer"
import { SessionImportOpencode } from "@eisencode/core/session/import-opencode"
import { InstructionEntry } from "@eisencode/core/session/instruction-entry"
import { ShellSelect } from "@eisencode/core/shell/select"
import { Shell } from "@eisencode/core/shell"
import { Job } from "@eisencode/core/job"
import { KV } from "@eisencode/core/kv"
import { Mcp } from "@eisencode/core/mcp/index"
import { Global } from "@eisencode/util/global"
import { FSUtil } from "@eisencode/util/fs-util"
import { InstructionDiscovery } from "@eisencode/core/instruction-discovery"
import { LocationServiceMap } from "@eisencode/core/location-service-map"
import { LocationActivity } from "@eisencode/core/location-activity"
import { Identity } from "@eisencode/core/machine/identity"
import { Machines } from "@eisencode/core/machine/machines"
import { SessionSearchBuild } from "@eisencode/core/session/search-build"
import { UniversalSessions } from "@eisencode/core/session/universal"
import { ModelsDev } from "@eisencode/core/models-dev"
import { SessionRestart } from "@eisencode/core/session/execution/restart"
import { Automation } from "@eisencode/core/automation"
import { PluginUpdate } from "@eisencode/core/plugin/update"
import { SdkPlugins } from "@eisencode/core/plugin/sdk"
import { WellKnown } from "@eisencode/core/wellknown"
import { PushList } from "@eisencode/core/push/list"
import { PushSender } from "@eisencode/core/push/sender"
import { PushWatcher } from "@eisencode/core/push/watcher"
import { Workspace } from "@eisencode/core/workspace"
import { Watcher } from "@eisencode/core/filesystem/watcher"
import { FileWatch } from "@eisencode/core/filesystem/file-watch"
import { HttpEffect, HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Context, Effect, Layer, Option } from "effect"
import { Base64 } from "effect/encoding"
import { Api } from "./api"
import { ServerAuth } from "./auth"
import { CorsConfig } from "./cors"
import { handlers } from "./handlers"
import { authorizationLayer } from "./middleware/authorization"
import { schemaErrorLayer } from "./middleware/schema-error"
import { defectResponseLayer } from "./middleware/defect-response"
import { ServerPairing } from "./pairing"
import { layer } from "./location"
import { formLocationLayer } from "./middleware/form-location"
import { sessionLocationLayer } from "./middleware/session-location"
import { ServerInfo } from "./server-info"
import type { ServerOptions } from "./options"

const applicationServiceNodes = [
  App.node,
  CodeModeApi.node,
  Global.node,
  FSUtil.node,
  Database.node,
  KV.node,
  Bus.node,
  // Before the jobs and sessions, so they are released after them: a shutdown's interrupted shell calls and jobs
  // still reach the daemon to stop their commands, and a command being created never falls back to spawning.
  PersistentPty.node,
  // Daemon-run shell commands belong to the server, so a Location closing never takes them down.
  Shell.daemonNode,
  EventLogger.node,
  httpClient,
  Job.node,
  Project.node,
  Project.sweepNode,
  Worktree.node,
  Session.node,
  Instance.node,
  SessionTransfer.node,
  SessionImportOpencode.node,
  InstructionEntry.node,
  SdkPlugins.node,
  PluginUpdate.node,
  PermissionSaved.node,
  PtyTicket.node,
  Credential.node,
  WellKnown.node,
  ServerPairing.node,
  LocationServiceMap.node,
  LocationActivity.node,
  SessionRestart.node,
  Automation.node,
  // Read by the blob route.
  BlobStore.node,
  // Started with the server, so its leader election and polling resume jobs even before anyone calls the video API.
  VideoGeneration.node,
  SessionSearchBuild.node,
  UniversalSessions.node,
  Workspace.node,
  // The machine list: where a carrier hands over the workers dialing in from other computers.
  Machines.node,
  // The home's key, which the link's handshake signs with.
  Identity.node,
  FileWatch.node,
  PushList.node,
  PushSender.node,
  PushWatcher.node,
] as const
const applicationServices = LayerNode.group(applicationServiceNodes)

export function createRoutes(
  options: ServerOptions = {},
  serviceURLs: () => ReadonlyArray<string> = () => [],
  overrides: LayerNode.Replacements = [],
) {
  return makeRoutes(options.password ? Option.some(options.password) : Option.none(), options, serviceURLs, overrides)
}

type InstanceNode = (
  replacements: () => LayerNode.Replacements,
) => LayerNode.Provider<Instance.Service, never, typeof Node.tags.values.global>

export function createEmbeddedRoutes(
  options: ServerOptions = {},
  overrides: LayerNode.Replacements = [],
  instances?: InstanceNode,
) {
  return makeRoutes(Option.none(), options, () => [], overrides, instances)
}

function makeRoutes(
  password: Option.Option<string>,
  options: ServerOptions,
  serviceURLs: () => ReadonlyArray<string>,
  // Runtime-profile replacements (e.g. workerd) applied after the standard set, so later entries win.
  overrides: LayerNode.Replacements,
  instances?: InstanceNode,
) {
  const auth = ServerAuth.Config.configLayer({ password })
  // Code Mode `eisencode://` fetches go straight to this router, set once the router below is built. They carry the
  // server's own credential, added here after the script handed the request over, so the script never sees it.
  const credential = Option.map(password, (value) => `Basic ${Base64.encode(`eisencode:${value}`)}`)
  let internal: ((request: Request) => Promise<Response>) | undefined
  const standard: LayerNode.Replacements = [
    CodeModeApi.node.replace(
      Layer.succeed(
        CodeModeApi.Service,
        CodeModeApi.Service.of({
          fetch: (request) =>
            Effect.suspend(() => {
              const handle = internal
              if (!handle) return Effect.fail(new Error("The Eisencode API is not ready yet."))
              if (Option.isSome(credential)) request.headers.set("authorization", credential.value)
              return Effect.tryPromise({
                try: () => handle(request),
                catch: (error) => (error instanceof Error ? error : new Error(String(error))),
              })
            }),
        }),
      ),
    ),
    Database.node.replace(Database.configured(options.database)),
    PersistentPty.node.replace(PersistentPty.configured(options.pty)),
    Bus.node.replace(Bus.configured({ persist: options.events?.persist })),
    App.node.replace(App.configured(options.app)),
    ModelsDev.node.replace(ModelsDev.configured(options.models)),
    httpFetch.replace(fetchLayer(options.fetch)),
    Watcher.node.replace(Watcher.configured({ enabled: options.fs?.filewatcher })),
    FileWatch.node.replace(FileWatch.configured({ enabled: options.fs?.filewatcher })),
    FileSystemSearch.node.replace(FileSystemSearch.configured({ fff: options.fs?.fff })),
    Global.node.replace(Global.layerWith(options.config?.directory ? { config: options.config.directory } : {})),
    Config.node.replace(
      Config.configured({
        project: options.config?.project,
        claude: options.config?.claude,
        file: options.config?.file,
        content: options.config?.content,
      }),
    ),
    InstructionDiscovery.node.replace(
      InstructionDiscovery.configured({
        project: options.config?.project,
        claude: options.instructions?.claude,
      }),
    ),
    ShellSelect.node.replace(ShellSelect.configured({ gitbash: options.windows?.gitbash })),
    Mcp.node.replace(
      Mcp.configured({
        clientInfo: {
          name: "eisencode",
          version: options.app?.version ?? "unknown",
        },
      }),
    ),
  ]
  const build = (overrides: LayerNode.Replacements) => {
    const replacements: LayerNode.Replacements = [
      ...standard,
      // Private instances resolve this list lazily so they inherit the complete host graph, including the selector.
      ...(instances ? [Instance.node.replace(instances(() => replacements))] : []),
      ...overrides,
    ]
    return AppNodeBuilder.build(applicationServices, replacements)
  }
  const serviceLayer = options.simulation
    ? Layer.unwrap(
        Effect.gen(function* () {
          const { simulationReplacements } = yield* Effect.promise(() => import("@eisencode/simulation/backend"))
          const simulation = yield* simulationReplacements({ version: App.make(options.app).version })
          return build([...overrides, ...simulation])
        }),
      )
    : build(overrides)
  return serviceLayer.pipe(
    Layer.flatMap((context) => {
      const services = Layer.succeedContext(context)
      const requestServices = Layer.merge(
        Layer.succeedContext(
          Context.pick(
            Database.Service,
            Credential.Service,
            PermissionSaved.Service,
            PluginUpdate.Service,
            Project.Service,
            WellKnown.Service,
          )(context),
        ),
        ServerInfo.layer(serviceURLs, Context.get(context, Global.Service).tmp, options.app),
      )
      const api = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
        Layer.provide(handlers.pipe(Layer.provide(services), Layer.provide(Layer.succeed(CorsConfig, options)))),
        Layer.provide(formLocationLayer),
        Layer.provide(sessionLocationLayer),
        Layer.provide(layer),
        Layer.provide(authorizationLayer),
        Layer.provide(schemaErrorLayer),
        Layer.provide(auth),
        HttpRouter.provideRequest(requestServices),
        Layer.merge(defectResponseLayer),
        Layer.provideMerge(services),
        Layer.provideMerge(HttpRouter.layer),
        Layer.tap((context) =>
          Effect.sync(() => {
            internal = Context.get(context, HttpRouter.HttpRouter)
              .asHttpEffect()
              .pipe(HttpEffect.toWebHandlerWith(context))
          }),
        ),
      )
      return Layer.merge(api, V1Migration.layer.pipe(Layer.provide(services)))
    }),
  )
}
