#!/usr/bin/env bun

// End-to-end model-run smoke: a compiled CLI answers a prompt through a local
// mock provider. Where service-smoke proves the service lifecycle, this proves
// the part a user actually touches — `eisencode run` reads config, routes the
// provider request over HTTP, streams the completion back and renders it.
// Runs against a Bun.serve mock on 127.0.0.1, so it needs no network and no
// real provider.

import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const target = `cli-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const directory = path.join(import.meta.dir, "..", "dist", target, "bin")
const binary = path.join(directory, `eisencode${process.platform === "win32" ? ".exe" : ""}`)
if (!(await Bun.file(binary).exists())) throw new Error(`Missing compiled CLI in ${directory}`)

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "eisencode-run-smoke-")))
const env = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  EISENCODE_TEST_HOME: root,
  EISENCODE_DB: path.join(root, "eisencode.db"),
  XDG_CACHE_HOME: path.join(root, "cache"),
  XDG_CONFIG_HOME: path.join(root, "config"),
  XDG_DATA_HOME: path.join(root, "data"),
  XDG_STATE_HOME: path.join(root, "state"),
}

// The mock provider: one model, SSE streaming plus a non-streaming fallback.
let chatRequests = 0
let sawStreaming = false
let sawModel: string | undefined
const encoder = new TextEncoder()
const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
  encoder.encode(
    `data: ${JSON.stringify({
      id: "chatcmpl-mock",
      object: "chat.completion.chunk",
      model: "ok-model",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`,
  )
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (url.pathname.endsWith("/models") && request.method === "GET")
      return Response.json({ object: "list", data: [{ id: "ok-model", object: "model" }] })
    if (url.pathname.endsWith("/chat/completions") && request.method === "POST") {
      chatRequests++
      const body = (await request.json().catch(() => ({}))) as { model?: string; stream?: boolean }
      sawModel = body.model
      if (body.stream === false)
        return Response.json({
          id: "chatcmpl-mock",
          object: "chat.completion",
          model: body.model ?? "ok-model",
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        })
      sawStreaming = true
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(chunk({ role: "assistant", content: "" }, null))
          controller.enqueue(chunk({ content: "OK" }, null))
          controller.enqueue(chunk({}, "stop"))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
        },
      })
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      })
    }
    return new Response("not found", { status: 404 })
  },
})

const config = {
  $schema: "https://eisencode.tech/v2/cli.json",
  model: "mock/ok-model",
  provider: {
    mock: {
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "smoke" },
      models: { "ok-model": { name: "OK Model" } },
    },
  },
}
const configPath = path.join(env.XDG_CONFIG_HOME, "eisencode", "eisencode.json")
await fs.mkdir(path.dirname(configPath), { recursive: true })
await fs.writeFile(configPath, JSON.stringify(config, null, 2))
console.log(`mock provider on 127.0.0.1:${server.port}, config at ${configPath}`)

const fail = async (message: string) => {
  await teardown()
  throw new Error(message)
}

// The managed service `run` starts outlives the prompt; stop it so the smoke
// never leaks a process or its temp home. Best-effort: a failed stop must not
// mask the real result.
async function teardown() {
  await Bun.spawn([binary, "service", "stop"], { env, stdout: "ignore", stderr: "ignore" }).exited.catch(
    () => {},
  )
  server.stop(true)
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

let killChild: (() => void) | undefined
const watchdog = setTimeout(() => {
  killChild?.()
  void fail("`eisencode run` did not answer within 180 seconds")
}, 180_000)
try {
  const child = Bun.spawn([binary, "run", "--model", "mock/ok-model", "Reply with exactly the word OK"], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  killChild = () => child.kill()
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  if (exitCode !== 0) await fail(`\`eisencode run\` exited with code ${exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`)
  if (!stdout.includes("OK")) await fail(`answer missing from output\nstdout: ${stdout}\nstderr: ${stderr}`)
  if (chatRequests === 0) await fail("`eisencode run` finished without any provider request reaching the mock")
  if (sawModel !== "ok-model") await fail(`provider saw model ${String(sawModel)} instead of ok-model`)
  if (!sawStreaming) console.log("note: mock served a non-streaming completion")
  console.log("run smoke passed: the compiled CLI answered through the mock provider")
} finally {
  clearTimeout(watchdog)
  await teardown()
}
