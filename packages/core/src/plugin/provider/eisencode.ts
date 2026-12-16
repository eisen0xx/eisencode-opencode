import { isDeepStrictEqual } from "node:util"
import { Duration, Effect, Equal, FiberHandle, Option, Schema, Scope, Semaphore, Stream } from "effect"
import { define } from "@eisencode/plugin/effect/plugin"
import type { SessionHttpResponse } from "@eisencode/plugin/effect/session"
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  HttpMethod,
} from "effect/http"
import { App } from "../../app.js"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { ConfigIntegration } from "../../config/integration.js"
import { ConfigProviderPlugin } from "../../config/plugin/provider.js"
import { SkillFile } from "../../config/plugin/skill-file.js"
import { ConsoleAccess } from "../../console-access.js"
import { Credential } from "../../credential.js"
import { Flag } from "../../flag.js"
import { InstructionDiscovery } from "../../instruction-discovery.js"
import { Integration } from "../../integration.js"
import { IntegrationConnection } from "../../integration/connection.js"
import { Provider } from "../../provider.js"
import { AbsolutePath } from "../../schema.js"
import { SharedCache } from "../../shared-cache.js"
import { Skill } from "../../skill.js"
import { SkillDiscovery } from "../../skill/discovery.js"
import { WebSearch } from "../../websearch.js"
import { EisencodeArtifacts } from "./eisencode-artifacts.js"
import { EisencodeWatches } from "./eisencode-watches.js"
import { ProviderRefresh } from "./refresh.js"

// Console's 403 when the organization enforces SSO and the user's SSO proof is missing or expired.
const SsoRequired = Schema.Struct({
  _tag: Schema.Literal("SsoRequired"),
  orgId: Schema.String,
  connectionId: Schema.String,
})
// Console's 401 when the session behind the access token was revoked or expired.
const Unauthorized = Schema.Struct({ _tag: Schema.Literal("Unauthorized") })
// The workspace's instructions arrive whole, its skills as versions whose files download separately.
const ConsoleInstructions = Schema.Struct({
  instructions: Schema.Array(Schema.Struct({ id: Schema.String, content: Schema.String })),
})
/** The `GET /api/v2/config` response header Console sends while the caller has workspace instructions and skills. */
const listsHeader = "x-eisencode-instructions-skills"
const ConsoleSkills = Schema.Struct({
  skills: Schema.Array(Schema.Struct({ slug: Schema.String, version: Schema.String })),
})
const SkillBundle = Schema.Struct({
  slug: Schema.String,
  files: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.String })),
})
type ConsoleSkill = { readonly skill: Skill.Info; readonly files: Record<string, string> }
type ConsoleConfig = NonNullable<Effect.Success<ReturnType<typeof fetchConfig>>> & {
  readonly instructions: (typeof ConsoleInstructions.Type)["instructions"]
  readonly skills: (typeof ConsoleSkills.Type)["skills"]
}
const signedOutMessage = "Reconnect Eisencode Console to continue"
const ssoMessage = (organization: string | undefined) =>
  `Sign in with SSO again to use ${organization ?? "your Eisencode Console organization"}`

class SsoRequiredError extends Schema.TaggedError<SsoRequiredError>()("EisencodeConsole.SsoRequired", {
  organization: Schema.optional(Schema.String),
  url: Schema.String,
}) {
  override get message() {
    return `${ssoMessage(this.organization)}.`
  }
}

// The Console session or refresh token was revoked or expired; only a new device login recovers.
class SignedOutError extends Schema.TaggedError<SignedOutError>()("EisencodeConsole.SignedOut", {}) {
  override get message() {
    return `${signedOutMessage}.`
  }
}

export const EisencodePlugin = define<
  | HttpClient.HttpClient
  | Bus.Service
  | Config.Service
  | Flag.Service
  | InstructionDiscovery.Service
  | SharedCache.Service
  | Skill.Service
  | Scope.Scope
>({
  id: "eisen.provider.eisen",
  effect: Effect.fn(function* (ctx) {
    const disableFree = ["1", "true"].includes(process.env.EISENCODE_DISABLE_FREE_MODELS?.toLowerCase() ?? "")
    const client = yield* HttpClient.HttpClient
    // Every request here goes to the Console, which reads the User-Agent to tell which Eisencode a member runs
    // and whether it evaluates the policies it is being sent.
    const http = HttpClient.mapRequest(client, HttpClientRequest.setHeader("User-Agent", App.useragent(ctx.app)))
    const config = yield* Config.Service
    const flags = yield* Flag.Service
    const discovery = yield* InstructionDiscovery.Service
    const skills = yield* Skill.Service
    const cache = yield* SharedCache.Service
    const scope = yield* Scope.Scope
    const loading = Semaphore.makeUnsafe(1)
    type ActiveConnection = Effect.Success<ReturnType<typeof ctx.integration.connection.active>>
    let snapshot: {
      // The Console's regular Eisencode config, merged as an integration config layer.
      remote: ConsoleConfig | undefined
      connection: ActiveConnection
      organization: string | undefined
    } = { remote: undefined, connection: undefined, organization: undefined }
    let instructions: InstructionDiscovery.File[] = []
    // Tagged with the account and workspace they were downloaded for, so a switch hides them right away.
    let consoleSkills: { owner: string; items: ConsoleSkill[] } = { owner: "", items: [] }
    const owner = (from: typeof snapshot) =>
      `${IntegrationConnection.key(from.connection) ?? ""}:${from.organization ?? ""}`
    // A newer config's skill download replaces one still in flight.
    const skillDownload = yield* FiberHandle.make<void, never>()
    // Status last reported for the active connection, so inference failures can name the fix.
    let reported: IntegrationConnection.Status | undefined
    let explainers: Effect.Success<ReturnType<typeof ctx.session.hook>>[] = []
    const watches = yield* EisencodeWatches.make(ctx, http)
    const artifacts = yield* EisencodeArtifacts.make(ctx, http)

    // Every project signed in to the same workspace shares one fetch, reused while it is younger than `maxAge`.
    const load = Effect.fn("EisencodePlugin.load")(function* (maxAge: Duration.Input = Duration.minutes(1)) {
      const connection = yield* ctx.integration.connection.active("eisen")
      if (!connection) {
        reported = undefined
        return { remote: undefined, connection, organization: undefined }
      }
      const status = (status: IntegrationConnection.Status | undefined) => {
        reported = status
        return ctx.integration.connection.status({ integrationID: "eisen", connection, status })
      }
      return yield* ctx.integration.connection.resolve(connection).pipe(
        Effect.flatMap((credential) => {
          if (!credential || credential.type === "external")
            return Effect.succeed({ remote: undefined, connection, organization: undefined })
          const workspace = workspaceKey(connection, credential)
          // Each list has its own cache entry, so a failing or malformed one keeps its last copy, or none, and never
          // holds back the config and its policies. `SharedCache` already logs the failure.
          const list = <A>(name: string, load: Effect.Effect<ReadonlyArray<A>, unknown>) =>
            cache
              .get({ key: `eisencode-console-${name}:${workspace}`, interval: maxAge, load })
              .pipe(Effect.orElseSucceed((): ReadonlyArray<A> => []))
          return cache
            .get({
              key: `eisencode-console:${workspace}`,
              interval: maxAge,
              // A sign-in error is Console's answer for this sign-in, so it is shared like a config rather than
              // replaced by the last config, as a network failure is.
              load: fetchConfig(http, credential).pipe(
                Effect.map((remote) => ({ remote })),
                Effect.catch((cause) =>
                  connectionStatus(cause) ? Effect.succeed({ failed: cause }) : Effect.fail(cause),
                ),
              ),
            })
            .pipe(
              Effect.flatMap((result) =>
                "failed" in result ? Effect.fail(result.failed) : Effect.succeed(result.remote),
              ),
              Effect.flatMap((remote) =>
                remote?.lists
                  ? Effect.all(
                      {
                        instructions: list(
                          "instructions",
                          fetchList(http, credential, "/api/v2/instructions", ConsoleInstructions).pipe(
                            Effect.map((body) => body?.instructions ?? []),
                          ),
                        ),
                        skills: list(
                          "skills",
                          fetchList(http, credential, "/api/v2/skills", ConsoleSkills).pipe(
                            Effect.map((body) => body?.skills ?? []),
                          ),
                        ),
                      },
                      { concurrency: 2 },
                    ).pipe(Effect.map((lists): ConsoleConfig => ({ ...remote, ...lists })))
                  : Effect.succeed(remote && { ...remote, instructions: [], skills: [] }),
              ),
              Effect.map((remote) => ({
                remote,
                connection,
                organization: organizationName(credential),
              })),
            )
        }),
        Effect.tap(() => status(undefined)),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            // Only well-formed Console errors change the connection status; anything else may be transient.
            const next = connectionStatus(cause)
            if (next) yield* status(next)
            yield* Effect.logWarning("failed to load Eisencode provider config", { cause })
            // A load that fails for the connection already in place keeps its last config: dropping it
            // would lift organization policy while personal credentials keep working.
            return IntegrationConnection.key(connection) === IntegrationConnection.key(snapshot.connection)
              ? { remote: snapshot.remote, connection, organization: snapshot.organization }
              : { remote: undefined, connection, organization: undefined }
          }),
        ),
      )
    })
    // The Console document as config layered it. Its providers apply at this plugin's position in the provider chain,
    // while the rest of the document merges through config.
    let integrated: ConfigIntegration.Document | undefined
    const integrate = Effect.fnUntraced(function* (document: ConfigIntegration.Document | undefined) {
      yield* config.integration?.(Integration.ID.make("eisen"), document) ?? Effect.void
      integrated = (yield* config.entries()).find(
        (entry): entry is ConfigIntegration.Document =>
          entry instanceof ConfigIntegration.Document && entry.integrationID === Integration.ID.make("eisen"),
      )
    })
    // Policies and providers ride on the snapshot, so a credential switch, disconnect, or 404 replaces them too.
    const publish = Effect.fnUntraced(function* (next: typeof snapshot) {
      // The config merges as one integration document, which config loads right after managed policies.
      const document =
        next.remote &&
        next.connection &&
        ConfigIntegration.make({
          integrationID: Integration.ID.make("eisen"),
          connection:
            next.connection.type === "credential"
              ? { ...next.connection, id: Credential.ID.make(next.connection.id) }
              : next.connection,
          organization: next.organization,
          // `make` keeps only the standard config keys, so instructions and skills stay here.
          info: next.remote,
        })
      yield* integrate(document)
      // Managed `integration.use: deny` makes config layer a policies-only copy, which withholds instructions,
      // skills and event watches too. Config keeps the document it holds when handed a deep-equal one, so compare by
      // content.
      const allowed = document !== undefined && (!config.integration || isDeepStrictEqual(integrated, document))
      yield* syncInstructionsAndSkills(next, allowed)
      const watching = allowed && next.remote?.watches === true && (yield* flags.enabled("console_watches"))
      yield* syncWatches(watching ? next.connection : undefined)
      yield* artifacts.sync(allowed && next.remote?.artifacts === true ? next.connection : undefined, watching)
    })
    // Watching starts when the console_watches flag is on and the Console's config says the workspace has event watches,
    // and stops when either no longer holds.
    const syncWatches = Effect.fnUntraced(
      function* (connection: ActiveConnection) {
        const credential = connection && (yield* ctx.integration.connection.resolve(connection))
        if (!connection || !credential || credential.type === "external") return yield* watches.sync(undefined)
        yield* watches.sync({
          key: workspaceKey(connection, credential),
          server: yield* normalizeServer(ConsoleAccess.server(credential)),
          headers: ctx.integration.connection
            .resolve(connection)
            .pipe(
              Effect.flatMap((current) =>
                current && current.type !== "external"
                  ? Effect.succeed(ConsoleAccess.headers(current))
                  : Effect.fail(new Error("Eisencode Console is not connected")),
              ),
            ),
        })
      },
      Effect.catch((cause) => Effect.logWarning("failed to start Console event watches", { cause })),
    )
    const syncInstructionsAndSkills = (next: typeof snapshot, allowed: boolean) => {
      const remote = allowed ? next.remote : undefined
      instructions = (remote?.instructions ?? []).map(
        (item) =>
          new InstructionDiscovery.File({ path: `Eisencode Console instruction ${item.id}`, content: item.content }),
      )
      if (!allowed) consoleSkills = { owner: "", items: [] }
      // Skills download in the background, so startup and config changes never wait on them. The current ones stay
      // until the download replaces them.
      return FiberHandle.run(
        skillDownload,
        loadSkills(next.connection, remote?.skills ?? []).pipe(
          Effect.flatMap((loaded) => {
            // A failed load keeps the skills already shown.
            if (!loaded) return Effect.void
            consoleSkills = { owner: owner(next), items: loaded }
            return skills.reload()
          }),
        ),
      )
    }
    const loadSkills = Effect.fnUntraced(
      function* (
        connection: ActiveConnection,
        listed: ReadonlyArray<{ readonly slug: string; readonly version: string }>,
      ) {
        if (listed.length === 0 || !connection) return []
        const credential = yield* ctx.integration.connection.resolve(connection)
        if (!credential || credential.type === "external") return []
        const server = yield* normalizeServer(ConsoleAccess.server(credential))
        const workspace = workspaceKey(connection, credential)
        const loaded = yield* Effect.forEach(
          listed,
          (item) => {
            const input = {
              key: `eisencode-console-skill:${workspace}:${item.slug}`,
              interval: Duration.infinity,
              load: downloadSkill(http, server, item.slug, ConsoleAccess.headers(credential)).pipe(
                Effect.map((skill) => ({ version: item.version, skill })),
              ),
            }
            // Every project shares one download per skill. Any other version, or a failure, downloads again; a failed
            // download keeps the last copy that loaded.
            return cache.get(input).pipe(
              Effect.filterOrFail((cached) => cached.version === item.version),
              Effect.catch(() => cache.get({ ...input, force: true })),
              Effect.map((cached) => cached.skill),
              Effect.catch((cause) =>
                Effect.logWarning("failed to load Console skill", { slug: item.slug, cause }).pipe(
                  Effect.as(undefined),
                ),
              ),
            )
          },
          { concurrency: 8 },
        )
        return loaded.filter((item) => item !== undefined)
      },
      Effect.catch((cause) => Effect.logWarning("failed to load Console skills", { cause }).pipe(Effect.as(undefined))),
    )
    const search = (providerID: WebSearch.ID, connection: NonNullable<ActiveConnection>) => ({
      id: providerID,
      name: "Eisencode Web Search",
      execute: (input: WebSearch.ProviderInput) =>
        Effect.gen(function* () {
          const active = yield* ctx.integration.connection.active("eisen")
          if (!active || IntegrationConnection.key(active) !== IntegrationConnection.key(connection))
            return yield* Effect.fail(new Error("Eisencode Console connection changed"))
          const credential = yield* ctx.integration.connection.resolve(active)
          if (!credential || credential.type === "external")
            return yield* Effect.fail(new Error("Eisencode Console is not connected"))
          const metadata = credential.metadata
          const orgID = typeof metadata?.orgID === "string" ? metadata.orgID : undefined
          const token = credential.type === "oauth" ? credential.access : credential.key
          const server = yield* normalizeServer(ConsoleAccess.server(credential))
          const request = yield* HttpClientRequest.post(`${server}/api/websearch`).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.setHeaders(orgID ? { "x-org-id": orgID } : {}),
            HttpClientRequest.schemaBodyJson(WebSearch.Input)({
              query: input.query,
              providerID,
            }),
          )
          const response = yield* follow(http, request).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(WebSearch.Response)),
            Effect.scoped,
            Effect.timeoutOrElse({
              duration: Duration.seconds(25),
              orElse: () => Effect.fail(new Error("Eisencode web search request timed out")),
            }),
          )
          if (response.providerID !== providerID) {
            return yield* Effect.fail(
              new Error(`Eisencode web search returned provider ${response.providerID} instead of ${providerID}`),
            )
          }
          return response.results
        }),
    })

    yield* ctx.integration.transform((editor) => {
      editor.update("eisen", (integration) => {
        integration.name = "eisencode"
      })
      // API-KEY-ONLY (2026-12-16): the eisen integration registers only the
      // API-key method. The former OAuth "Eisencode account" device login let
      // a stored credential silently override the config apiKey on every
      // request (model-resolver resolves the stored credential first), which
      // caused the 2026-12-16 alias 401 outage. Account sign-in belongs to
      // other surfaces; the eisen provider here serves config keys only.
      editor.method.update({ integrationID: "eisen", method: { type: "key", label: "API key (service account)" } })
    })

    snapshot = yield* load()
    yield* publish(snapshot)
    yield* ctx.provider.transform((providers) => {
      if (integrated) ConfigProviderPlugin.integrate(providers, integrated)
    })
    yield* ctx.provider.transform((providers) => {
      const item = providers.get(Provider.ID.eisencode)
      if (!item) return
      const hasKey = Boolean(
        process.env.EISENCODE_API_KEY ||
          snapshot.connection ||
          (item.provider.settings?.apiKey && item.provider.settings.apiKey !== "public"),
      )
      providers.update(item.provider.id, (provider) => {
        // The ex-upstream tier rides the eisen Console integration: without a key or an active
        // connection it must not be offered.
        provider.integrationID = provider.integrationID ?? Integration.ID.make("eisen")
        if (hasKey || !disableFree) {
          provider.activation = "enabled"
          if (!hasKey) provider.settings = { ...provider.settings, apiKey: "public" }
        }
      })
    })
    yield* ctx.model.transform((models) => {
      const item = models.provider.get(Provider.ID.eisencode)
      if (!item) return
      const hasKey = Boolean(
        process.env.EISENCODE_API_KEY ||
          snapshot.connection ||
          (item.provider.settings?.apiKey && item.provider.settings.apiKey !== "public"),
      )
      if (hasKey) return
      for (const model of models.list(item.provider.id)) {
        if (!model.cost.some((cost) => cost.input > 0)) continue
        models.update(item.provider.id, model.id, (draft) => {
          draft.enabled = false
        })
      }
    })
    // The Console's config selects its provider only when the workspace enabled hosted search and the member's policy
    // allows it; otherwise its searches fail, so the provider is offered only then. The selection still merges as
    // config, where the user's own choice wins.
    yield* ctx.websearch.transform((editor) => {
      const provider = WebSearch.ID.make("eisen")
      if (snapshot.remote?.websearch && snapshot.remote.websearch.provider === provider && snapshot.connection)
        editor.add(search(provider, snapshot.connection))
    })
    yield* discovery.transform((editor) => instructions.forEach((file) => editor.add(file)))
    yield* skills.transform((editor) => {
      if (consoleSkills.owner !== owner(snapshot)) return
      consoleSkills.items.forEach((item) => editor.add(item.skill, item.files))
    })

    const apply = Effect.fn("EisencodePlugin.apply")(function* (next: typeof snapshot) {
      snapshot = next
      yield* publish(next)
      yield* guard(next)
      yield* Effect.all(
        [ctx.provider.reload(), ctx.websearch.reload(), ctx.mcp.reload(), discovery.reload(), skills.reload()],
        { concurrency: 5, discard: true },
      )
    })
    const refresh = () => loading.withPermit(load().pipe(Effect.andThen(apply)))
    // Annotated: `apply` re-registers the hooks that call `check`, which would otherwise make inference circular.
    const check = (maxAge?: Duration.Input): Effect.Effect<void> =>
      loading.withPermit(
        Effect.gen(function* () {
          const next = yield* load(maxAge)
          if (!Equal.equals(snapshot, next)) yield* apply(next)
        }),
      )

    // Console inference rejects a missing SSO sign-in with a generic 401/403. Re-check the Console config, which
    // reports the reason, and replace the response with instructions when the connection needs the user.
    // A client retrying rejected inference would otherwise send one config request per failed response.
    const explain = (event: SessionHttpResponse) =>
      Effect.gen(function* () {
        if (event.response.status !== 401 && event.response.status !== 403) return
        yield* check(Duration.seconds(30))
        const status = reported
        if (!status) return
        void event.response.body?.cancel()
        event.response = Response.json(
          {
            error: {
              type: "authentication_error",
              message: `${status.message}.`,
            },
          },
          { status: event.response.status },
        )
      })
    // Hooks are scoped per provider so requests to unrelated providers skip the HTTP hook path.
    const guard = Effect.fn("EisencodePlugin.guard")(function* (next: typeof snapshot) {
      yield* Effect.forEach(explainers, (registration) => registration.dispose, { discard: true })
      explainers = yield* Effect.forEach(
        next.connection ? new Set([Provider.ID.eisencode, ...Object.keys(next.remote?.providers ?? {})]) : [],
        (providerID) => ctx.session.hook("http.response", explain, { providerID }).pipe(Scope.provide(scope)),
      )
    })
    yield* guard(snapshot)

    // Console config can change independently of local credential activity, so re-fetch
    // periodically and only rebuild the catalog and search providers when the snapshot differs.
    // Only while connected: a signed-out location runs no timer and no credential lookups.
    const polling = yield* FiberHandle.make<void, never>()
    const poll = Effect.fnUntraced(function* () {
      if (!snapshot.connection) return yield* FiberHandle.clear(polling)
      yield* FiberHandle.run(polling, Effect.sleep(Duration.minutes(1)).pipe(Effect.andThen(check()), Effect.forever), {
        onlyIfMissing: true,
      })
    })
    yield* ProviderRefresh.onSwitch("eisen", refresh().pipe(Effect.andThen(poll())))
    yield* poll()
  }),
})

function fetchConfig(http: HttpClient.HttpClient, value: Credential.Key | Credential.OAuth) {
  // Scoped so responses whose body is never read (404, errors) are released here instead of by a GC-time abort.
  return HttpClient.withScope(http)
    .execute(
      HttpClientRequest.get(`${ConsoleAccess.server(value)}/api/v2/config`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeaders(ConsoleAccess.headers(value)),
      ),
    )
    .pipe(
      Effect.flatMap((response) =>
        Effect.gen(function* () {
          if (response.status === 404) return undefined
          if (response.status === 401) {
            const body = yield* HttpClientResponse.schemaBodyJson(Unauthorized)(response).pipe(Effect.option)
            if (Option.isSome(body)) return yield* new SignedOutError()
          }
          if (response.status === 403) {
            const body = yield* HttpClientResponse.schemaBodyJson(SsoRequired)(response).pipe(Effect.option)
            if (Option.isSome(body))
              return yield* new SsoRequiredError({
                organization: organizationName(value),
                url: yield* ssoUrl(ConsoleAccess.server(value), body.value.connectionId),
              })
          }
          const watches = response.headers[EisencodeWatches.header] !== undefined
          const lists = response.headers[listsHeader] !== undefined
          const artifacts = response.headers[EisencodeArtifacts.header] !== undefined
          const body = yield* HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap((ok) => ok.json))
          return { ...(yield* Schema.decodeUnknownEffect(ConfigIntegration.Remote)(body)), watches, lists, artifacts }
        }),
      ),
      Effect.scoped,
      // A Console that accepts the connection but never answers would otherwise hold the load, including the one at
      // startup, indefinitely. A timeout is a transient failure, which `SharedCache` retries.
      Effect.timeout(Duration.seconds(5)),
    )
}

// A 404 (none in the workspace) or a 403 other than SSO (the sign-in may not read them) is an empty list. Any other
// error, including a malformed body, fails so the caller keeps the last list.
function fetchList<A>(
  http: HttpClient.HttpClient,
  value: Credential.Key | Credential.OAuth,
  path: string,
  schema: Schema.Decoder<A>,
) {
  return HttpClient.withScope(http)
    .execute(
      HttpClientRequest.get(`${ConsoleAccess.server(value)}${path}`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeaders(ConsoleAccess.headers(value)),
      ),
    )
    .pipe(
      Effect.flatMap((response) =>
        Effect.gen(function* () {
          if (response.status === 404) return undefined
          if (
            response.status === 403 &&
            Option.isNone(yield* HttpClientResponse.schemaBodyJson(SsoRequired)(response).pipe(Effect.option))
          )
            return undefined
          return yield* HttpClientResponse.schemaBodyJson(schema)(yield* HttpClientResponse.filterStatusOk(response))
        }),
      ),
      Effect.scoped,
      Effect.timeout(Duration.seconds(5)),
    )
}

function ssoUrl(server: string, connectionID: string) {
  return normalizeServer(server).pipe(
    Effect.map((base) => {
      // Console only redirects to paths under its own base path after SSO.
      const redirectTo = `${new URL(base).pathname.replace(/\/+$/, "")}/`
      return `${base}/auth/sso/${encodeURIComponent(connectionID)}/start?redirectTo=${encodeURIComponent(redirectTo)}`
    }),
  )
}

function connectionStatus(cause: unknown): IntegrationConnection.Status | undefined {
  if (cause instanceof SsoRequiredError)
    return {
      status: "needs_auth",
      message: ssoMessage(cause.organization),
      url: cause.url,
    }
  if (
    cause instanceof SignedOutError ||
    (cause instanceof Integration.AuthorizationError && cause.cause instanceof SignedOutError)
  )
    return { status: "needs_auth", message: signedOutMessage }
  return undefined
}

// API keys carry no account or org, so the sign-in itself identifies the workspace.
function workspaceKey(
  connection: NonNullable<Parameters<typeof IntegrationConnection.key>[0]>,
  credential: Credential.Key | Credential.OAuth,
) {
  return JSON.stringify([
    ConsoleAccess.server(credential),
    IntegrationConnection.key(connection),
    credential.metadata?.orgID,
  ])
}

function organizationName(credential: Credential.Value) {
  return typeof credential.metadata?.orgName === "string" ? credential.metadata.orgName : undefined
}

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
// Headers that name or authenticate the caller. They stay with the Console's origin when a redirect leaves it.
const CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "proxy-authorization", "x-org-id"])

// The Console answers skill downloads with a presigned-storage redirect and web search through a gateway that may
// redirect too, so a redirect is a normal answer. Following it here, instead of letting fetch follow it, bounds the
// hops and keeps the connection's credentials from crossing an origin boundary.
function follow(
  http: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  redirects = 0,
): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError | Error, Scope.Scope> {
  // Scoped per hop so a caller's timeout or interruption aborts the request in flight.
  return HttpClient.withScope(http)
    .execute(request)
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.flatMap((response) => {
        const location = response.headers.location
        if (!REDIRECT_STATUSES.has(response.status) || !location) return HttpClientResponse.filterStatusOk(response)
        if (redirects >= MAX_REDIRECTS) return Effect.fail(new Error(`Too many redirects (more than ${MAX_REDIRECTS})`))
        return Effect.flatMap(redirectTarget(request, location), (target) =>
          // Release this hop's connection before the next request instead of holding it until the download ends.
          HttpClientResponse.stream(Effect.succeed(response)).pipe(
            Stream.runDrain,
            // The redirect's own body is irrelevant, so failing to read it must not fail the download.
            Effect.ignore,
            Effect.andThen(follow(http, redirected(request, target, response.status), redirects + 1)),
          ),
        )
      }),
    )
}

function redirectTarget(request: HttpClientRequest.HttpClientRequest, location: string) {
  return Effect.try({
    try: () => {
      const target = new URL(location, request.url)
      if (target.protocol !== "http:" && target.protocol !== "https:")
        throw new Error(`redirect to unsupported protocol ${target.protocol}`)
      return target
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
}

function redirected(request: HttpClientRequest.HttpClientRequest, target: URL, status: number) {
  // A 303 always, and a 301 or 302 after a POST, become a bodyless GET, as fetch would send them.
  const get = status === 303 || ((status === 301 || status === 302) && request.method === "POST")
  const headers =
    target.origin === new URL(request.url).origin
      ? request.headers
      : Object.fromEntries(Object.entries(request.headers).filter(([name]) => !CREDENTIAL_HEADERS.has(name)))
  // `HttpClientRequest.method` is typed `string`, while `make` only accepts a known method.
  // The `href` string keeps the location's query exactly as sent: a `URL` would decode and re-encode it,
  // which breaks a presigned archive download whose signature covers the encoding.
  return HttpClientRequest.make(get ? "GET" : (request.method as HttpMethod.HttpMethod))(target.href, {
    headers,
    body: get ? HttpBody.empty : request.body,
  })
}

function downloadSkill(http: HttpClient.HttpClient, server: string, slug: string, headers: Record<string, string>) {
  return Effect.gen(function* () {
    if (!SkillDiscovery.isSafeSegment(slug)) return yield* Effect.fail(new Error(`unsafe skill slug: ${slug}`))
    const bundle = yield* follow(
      http,
      HttpClientRequest.get(`${server}/api/v2/skills/${encodeURIComponent(slug)}`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeaders(headers),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(SkillBundle)), Effect.scoped, Effect.timeout("30 seconds"))
    if (bundle.slug !== slug) return yield* Effect.fail(new Error(`expected skill ${slug}, received ${bundle.slug}`))
    const unsafe = bundle.files.find((file) => !SkillDiscovery.isSafeRelativePath(file.path))
    if (unsafe) return yield* Effect.fail(new Error(`unsafe skill file path: ${unsafe.path}`))
    const main = bundle.files.find((file) => file.path === "SKILL.md")
    if (!main) return yield* Effect.fail(new Error(`skill ${slug} has no SKILL.md`))
    const parsed = SkillFile.parse(`/${slug}`, `/${slug}/SKILL.md`, main.content)
    if (parsed._tag !== "Parsed") return yield* Effect.fail(new Error(`skill ${slug} has an invalid SKILL.md`))
    return {
      skill: { ...parsed.skill, path: AbsolutePath.make(Skill.uri(slug, "SKILL.md")) },
      files: Object.fromEntries(
        bundle.files.filter((file) => file.path !== "SKILL.md").map((file) => [file.path, file.content]),
      ),
    } satisfies ConsoleSkill
  })
}

function normalizeServer(input: unknown) {
  return Effect.try({
    try: () => {
      if (typeof input !== "string") throw new Error("expected string")
      const url = new URL(input)
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("expected HTTP(S)")
      return `${url.origin}${url.pathname.replace(/\/+$/, "")}`
    },
    catch: (cause) =>
      new Error(`Invalid Eisencode server URL: ${cause instanceof Error ? cause.message : String(cause)}`),
  })
}

