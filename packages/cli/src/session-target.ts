import type { LocationGetOutput, ModelRef, EisencodeClient, SessionInfo } from "@eisencode/client/promise"
import { Model } from "@eisencode/schema/model"
import path from "node:path"
import { errorMessage } from "./util/error"

const SESSION_PAGE_LIMIT = 50

export type SessionTarget = {
  session: SessionInfo
  location: LocationGetOutput
  model: ModelRef | undefined
  agent: string | undefined
  resume: boolean
}

export type SessionTargetPreparation = (input: {
  client: EisencodeClient
  location: LocationGetOutput
  session: SessionInfo | undefined
  model: ModelRef | undefined
  agent: string | undefined
  signal?: AbortSignal
}) => Promise<{ model: ModelRef | undefined; agent: string | undefined }>

export class SessionTargetMutationError extends Error {
  override readonly name = "SessionTargetMutationError"

  constructor(cause: unknown) {
    super(errorMessage(cause), { cause })
  }
}

export async function resolveSessionTarget(input: {
  client: EisencodeClient
  location?: { directory?: string; workspace?: string }
  continue?: boolean
  session?: string
  fork?: boolean
  model?: ModelRef
  agent?: string
  environment?: Readonly<Record<string, string>>
  prepare: SessionTargetPreparation
  signal?: AbortSignal
}): Promise<SessionTarget> {
  const selection = await selectSession(input)
  const selected = selection.session
  const location =
    selection.location ??
    (await resolveLocation(
      input.client,
      selected ? { directory: selected.location.directory } : input.location,
      input.signal,
    ))
  const prepared = await input.prepare({
    client: input.client,
    location,
    session: selected,
    model: input.model ?? selected?.model,
    agent: input.agent ?? selected?.agent,
    signal: input.signal,
  })
  const session =
    selected ??
    (await input.client.session
      .create(
        {
          id: input.session,
          agent: prepared.agent,
          model: prepared.model,
          location: { directory: location.directory },
        },
        ...requestOptions(input.signal),
      )
      .catch((error) => {
        throw new SessionTargetMutationError(error)
      }))
  if (input.environment !== undefined)
    await input.client.session
      .environment({ sessionID: session.id, variables: input.environment }, ...requestOptions(input.signal))
      .catch((error) => {
        throw new SessionTargetMutationError(error)
      })
  return {
    session,
    location,
    model: prepared.model,
    agent: prepared.agent ?? session.agent,
    resume: selected !== undefined,
  }
}

export function parseSessionTargetModel(value?: string): ModelRef | undefined {
  if (!value) return
  const model = Model.Ref.parse(value)
  return { providerID: model.providerID, id: model.id, variant: model.variant }
}

async function selectSession(input: {
  client: EisencodeClient
  location?: { directory?: string }
  continue?: boolean
  session?: string
  fork?: boolean
  signal?: AbortSignal
}) {
  const explicit = input.session ? await findSession(input.client, input.session, input.signal) : undefined
  if (input.session && !explicit) {
    // The id may belong to a session the local opencode CLI created: import
    // it with its full history and open it (importing twice is open).
    const linked = await importOpencodeSession(input.client, input.session, input.signal)
    if (linked) return { session: linked }
    if (input.fork) throw new Error("Session not found")
    return { session: undefined }
  }
  if (explicit)
    return {
      session: input.fork
        ? await input.client.session
            .fork({ sessionID: explicit.id }, ...requestOptions(input.signal))
            .catch((error) => {
              throw new SessionTargetMutationError(error)
            })
        : explicit,
    }
  if (!input.continue) return { session: undefined }

  const location = await resolveLocation(input.client, input.location, input.signal)
  const selected = await latestSession(input.client, location, undefined, input.signal)
  if (!selected) return { session: undefined, location }
  return {
    session: input.fork
      ? await input.client.session.fork({ sessionID: selected.id }, ...requestOptions(input.signal)).catch((error) => {
          throw new SessionTargetMutationError(error)
        })
      : selected,
  }
}

/** Create a new worktree of the location's project, keeping the caller's subfolder when the worktree has it. */
export async function createWorktreeLocation(input: {
  client: EisencodeClient
  location?: { directory?: string }
  name?: string
  signal?: AbortSignal
}) {
  const base = await resolveLocation(input.client, input.location, input.signal)
  const created = await input.client.worktree
    .create(
      { projectID: base.project.id, from: base.project.directory, name: input.name },
      ...requestOptions(input.signal),
    )
    .catch((error) => {
      throw new SessionTargetMutationError(error)
    })
  const subfolder = path.relative(base.project.directory, base.directory)
  if (!subfolder || subfolder.startsWith("..") || path.isAbsolute(subfolder))
    return { root: created.directory, directory: created.directory }
  const directory = path.join(created.directory, subfolder)
  return resolveLocation(input.client, { directory }, input.signal).then(
    () => ({ root: created.directory, directory }),
    () => ({ root: created.directory, directory: created.directory }),
  )
}

export function findSession(client: EisencodeClient, sessionID: string, signal?: AbortSignal) {
  return client.session.get({ sessionID }, ...requestOptions(signal)).catch((error) => {
    if (error && typeof error === "object" && "_tag" in error && error._tag === "SessionNotFoundError") return undefined
    throw error
  })
}

/**
 * Import a session the local opencode CLI created (the source database is
 * only read) and return its eisencode info. Undefined when the id is not a
 * local opencode session — callers keep their "create with this id" behavior.
 */
export async function importOpencodeSession(
  client: EisencodeClient,
  sessionID: string,
  signal?: AbortSignal,
): Promise<SessionInfo | undefined> {
  try {
    const result = (await client.experimental.session.importOpencode(
      { sessionID },
      ...requestOptions(signal),
    )) as { data?: SessionInfo } | SessionInfo
    if (result && typeof result === "object" && "data" in result && result.data) return result.data
    return result as SessionInfo | undefined
  } catch {
    // not an opencode session, opencode not installed, or the server predates
    // the endpoint — every failure falls back to "unknown id"
    return undefined
  }
}

async function latestSession(
  client: EisencodeClient,
  location: LocationGetOutput,
  cursor?: string,
  signal?: AbortSignal,
): Promise<SessionInfo | undefined> {
  const page = await client.session.list(
    {
      directory: location.directory,
      parentID: null,
      archived: false,
      limit: SESSION_PAGE_LIMIT,
      order: "desc",
      ...(cursor ? { cursor } : {}),
    },
    ...requestOptions(signal),
  )
  const selected = page.data.find((session) => session.location.directory === location.directory)
  if (selected) return selected
  if (!page.cursor.next || page.data.length === 0) return
  return latestSession(client, location, page.cursor.next, signal)
}

function resolveLocation(client: EisencodeClient, location?: { directory?: string }, signal?: AbortSignal) {
  if (!location && !signal) return client.location.get()
  if (!location) return client.location.get(undefined, { signal })
  return client.location.get({ location }, ...requestOptions(signal))
}

function requestOptions(signal?: AbortSignal): [] | [{ signal: AbortSignal }] {
  return signal ? [{ signal }] : []
}
