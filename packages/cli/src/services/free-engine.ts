// The eisenfree engine gives eisencode the opencode free models with no
// account and no key. This service locates the eisenfree binary and runs
// one of its commands as a child process with the user's terminal
// attached, so streaming output, interactive chat and the web GUI behave
// exactly like the standalone tool. eisenfree is deliberately a separate
// program: eisencode never links its engine in-process, and uninstalling
// either tool leaves the other fully working.
import { Effect } from "effect"
import { spawn, type ChildProcess } from "node:child_process"
import { access, constants as fsConstants } from "node:fs/promises"
import { EOL } from "node:os"
import os from "node:os"
import path from "node:path"

const HINT = [
  "eisenfree — the free-models engine — is not installed.",
  "",
  "Install it with one line:",
  "  curl -fsSL https://eisencode.tech/eisenfree.sh | bash",
  "",
  "Windows PowerShell:",
  "  irm https://eisencode.tech/eisenfree.ps1 | iex",
].join(EOL)

async function canExecute(file: string): Promise<boolean> {
  try {
    await access(file, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

// findEngine looks for the binary at $EISENFREE_BIN, on the PATH, and in
// the usual install locations, so a user install is found even when the
// shell that launched eisencode has a stale PATH.
export async function findEngine(): Promise<string | undefined> {
  const name = process.platform === "win32" ? "eisenfree.exe" : "eisenfree"
  const override = process.env.EISENFREE_BIN
  if (override !== undefined && override !== "" && (await canExecute(override))) return override
  const directories = new Set([
    ...(process.env.PATH ?? "").split(path.delimiter),
    path.join(os.homedir(), ".local", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ])
  for (const directory of directories) {
    if (directory === "") continue
    const candidate = path.join(directory, name)
    if (await canExecute(candidate)) return candidate
  }
  return undefined
}

// runEngine spawns the engine with the given arguments, streams its
// terminal in both directions, forwards Ctrl-C, and mirrors its exit
// status into eisencode's own exit code.
export const runEngine = (args: ReadonlyArray<string>): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    void (async () => {
      const binary = await findEngine()
      if (binary === undefined) {
        process.stderr.write(HINT + EOL)
        process.exitCode = 1
        resume(Effect.void)
        return
      }
      let child: ChildProcess
      try {
        child = spawn(binary, [...args], { stdio: "inherit" })
      } catch (error) {
        process.stderr.write(`failed to start eisenfree: ${String(error)}${EOL}`)
        process.exitCode = 1
        resume(Effect.void)
        return
      }
      const forward = (signal: NodeJS.Signals) => {
        child.kill(signal)
      }
      process.on("SIGINT", forward)
      process.on("SIGTERM", forward)
      const detach = () => {
        process.off("SIGINT", forward)
        process.off("SIGTERM", forward)
      }
      child.on("error", (error) => {
        detach()
        process.stderr.write(`eisenfree failed to run: ${String(error)}${EOL}`)
        process.exitCode = 1
        resume(Effect.void)
      })
      child.on("exit", (code, signal) => {
        detach()
        // A signal death (Ctrl-C on the chat) must not look like success.
        process.exitCode = signal !== null ? 130 : (code ?? 1)
        resume(Effect.void)
      })
    })()
  })

export * as FreeEngine from "./free-engine"
