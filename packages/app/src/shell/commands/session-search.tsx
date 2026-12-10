import { useDialog, useDialogLayer } from "@eisencode/ui/context/dialog"
import { createSignal, startTransition } from "solid-js"
import { useGlobal } from "@/runtime/server/runtime"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { isServerFailed } from "@/runtime/server/health-machine"
import { useTabs } from "@/shell/tabs/tabs"
import { createKnownServerSessions, createServerSessionEntries, type CommandPaletteEntry } from "./palette"
import { CommandPaletteView } from "./dialog"

const RECENT_LIMIT = 10

const BY_OPENCODE = "[by opencode]"

type LinkedOpencodeSession = { id: string; title?: string; time_updated: number }

export function DialogSessionSearch() {
  const dialog = useDialog()
  const layer = useDialogLayer()
  const global = useGlobal()
  const language = useLanguage()
  const tabs = useTabs()
  const registry = useServers()

  const servers = registry.visible.filter((conn) => !isServerFailed(global.servers.health[ServerConnection.key(conn)]))

  // Linked opencode sessions, fetched once per dialog open. Only ids eisencode
  // does not know yet come back, so a row is always import-on-open.
  const [linked, setLinked] = createSignal<Map<ServerConnection.Key, LinkedOpencodeSession[]>>(new Map())
  for (const conn of servers) {
    const key = ServerConnection.key(conn)
    if (linked().has(key)) continue
    const ctx = global.serverCtx(key)
    if (!ctx) continue
    const snapshot = linked()
    snapshot.set(key, [])
    setLinked(new Map(snapshot))
    void ctx.sdk.api.experimental.session
      .linkedOpencode({}, {})
      .then((result) => {
        const rows = Array.isArray(result)
          ? result
          : result && "data" in result && Array.isArray(result.data)
            ? result.data
            : []
        const current = linked()
        current.set(
          key,
          rows.map((row) => ({ id: String(row.id), title: row.title ?? undefined, time_updated: row.time_updated })),
        )
        setLinked(new Map(current))
      })
      .catch(() => undefined)
  }

  const loaders = servers.flatMap((conn) => {
    const ctx = global.serverCtx(ServerConnection.key(conn))

    if (!ctx) return []

    const load = createServerSessionEntries({
      server: ServerConnection.key(conn),
      known: createKnownServerSessions(() => ctx),
      apply: ctx.data.session.apply,
      projects: ctx.projects.list,
      load: (search, signal) =>
        ctx.sdk.api.session.list({ parentID: null, search, archived: false, limit: 50 }, { signal }),
      get: (sessionID, signal) => ctx.sdk.api.session.get({ sessionID }, { signal }),
      untitled: () => language.t("command.session.new"),
      category: () => language.t("command.category.session"),
      recentCategory: () => language.t("palette.group.recentSessions"),
      recentLimit: RECENT_LIMIT,
    })

    const tag = registry.tag(conn)

    const format = (entries: CommandPaletteEntry[]) =>
      servers.length < 2 || !tag
        ? entries
        : entries.map((entry) => ({
            ...entry,
            description: language.t("palette.session.location", { project: entry.description ?? "", server: tag }),
          }))

    return [
      {
        items: (query: string) => format(load.items(query)),
        search: (query: string, signal: AbortSignal) => load.search(query, signal).then(format),
      },
    ]
  })

  const items = (query: string) => {
    const needle = query.trim().toLowerCase()
    const linkedEntries = servers.flatMap((conn) => {
      const key = ServerConnection.key(conn)
      const tag = registry.tag(conn)

      return (linked().get(key) ?? [])
        .filter(
          (session) =>
            !needle ||
            (session.title ?? "").toLowerCase().includes(needle) ||
            session.id.toLowerCase().includes(needle),
        )
        .map(
          (session): CommandPaletteEntry => ({
            id: `opencode-${session.id}`,
            type: "session",
            title: session.title || language.t("command.session.new"),
            description:
              servers.length < 2 || !tag
                ? BY_OPENCODE
                : language.t("palette.session.location", { project: BY_OPENCODE, server: tag }),
            category: language.t("command.category.session"),
            sessionID: session.id,
            server: key,
            directory: undefined,
            updated: session.time_updated,
          }),
        )
    })
    const entries = [...loaders.flatMap((loader) => loader.items(query)), ...linkedEntries].toSorted(
      (a, b) => (b.updated ?? 0) - (a.updated ?? 0),
    )

    return query ? entries : entries.slice(0, RECENT_LIMIT)
  }

  const select = (item: CommandPaletteEntry | undefined) => {
    if (dialog.closing || !item?.sessionID || !item.server) return

    const { server, sessionID } = item
    const directory = item.project?.worktree ?? item.directory
    const isLinked = (linked().get(server) ?? []).some((session) => session.id === sessionID)

    dialog.close(layer?.id)

    const open = () => {
      if (directory) global.serverCtx(server)?.projects.touch(directory)
      void startTransition(() => tabs.select(tabs.addSessionTab({ server, sessionId: sessionID })))
    }

    if (!isLinked) return open()

    // An opencode row imports with its full history first (idempotent), then opens.
    void global
      .serverCtx(server)
      ?.sdk.api.experimental.session.importOpencode({ sessionID }, {})
      .then(open)
      .catch(() => undefined)
  }

  // Each server is its own source, so a slow or failing server never holds back or hides another's sessions.
  return (
    <CommandPaletteView
      placeholder={language.t("home.sessions.search.placeholder")}
      items={items}
      sources={loaders.map((loader) => loader.search)}
      highlight={() => {}}
      select={select}
      close={() => dialog.close(layer?.id)}
      bare
      unhide={(entry) => {
        const server = entry.server
        const id = entry.sessionID

        if (!server || !id || !global.sessionPreferences.hidden(server, id)) return

        return () => {
          global.sessionPreferences.update("hidden", server, id, false)
          dialog.close(layer?.id)
        }
      }}
    />
  )
}
