import { describe, expect, test } from "bun:test"
import { AIError, ProviderInternalError, TransportError } from "@eisencode/ai/effect"
import { ModelRetry } from "@eisencode/core/model-retry"
import { Agent } from "@eisencode/schema/agent"
import { Model } from "@eisencode/schema/model"
import { Provider } from "@eisencode/core/provider"
import { SessionSchema } from "@eisencode/core/session/schema"
import { SessionRunnerRetry } from "@eisencode/core/session/runner/retry"
import { toSessionError } from "@eisencode/core/session/to-session-error"
import { Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const timeout = new AIError({
  reason: new TransportError({ message: "Timed out", transport: "http", operation: "request", code: "Timeout" }),
})
const internal = new AIError({ reason: new ProviderInternalError({ message: "internal" }) })
const dnsFailure = new AIError({
  reason: new TransportError({
    message: "getaddrinfo ENOTFOUND eisencode.tech",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://eisencode.tech/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new TransportError({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})

const input = (cause: AIError) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: SessionRunnerRetry.isRetryable(cause),
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause))).retry)
    return results
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("never stops retrying transport timeouts", () =>
    Effect.gen(function* () {
      expect(yield* decisions(timeout, 12)).toEqual(Array(12).fill(true))
    }),
  )

  it.effect("never stops retrying other transient failures", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 12)).toEqual(Array(12).fill(true))
    }),
  )

  it.effect("keeps retrying an unreachable host with gaps of at most 30 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const delays: number[] = []
      for (let i = 0; i < 40; i++) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) throw new Error("an unreachable host must never stop retrying")
        delays.push(decision.delay)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
      expect(Math.max(...delays)).toBeLessThanOrEqual(30_000)
    }),
  )

  it.effect("keeps a refused connection retrying", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 12)).toEqual(Array(12).fill(true))
    }),
  )

  it.effect("doesn't spend the general allowance on an unreachable host", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      for (let i = 0; i < 20; i++) expect((yield* policy(input(dnsFailure))).retry).toBe(true)
      for (let i = 0; i < 12; i++) expect((yield* policy(input(internal))).retry).toBe(true)
    }),
  )
})

describe("ModelRetry.retry", () => {
  it.effect("a call that keeps failing keeps retrying until the upstream recovers", () =>
    Effect.gen(function* () {
      let calls = 0
      const fiber = yield* Effect.forkDetach(
        ModelRetry.retry(Effect.suspend(() => (++calls < 15 ? Effect.fail(internal) : Effect.succeed("recovered")))),
      )
      // The gaps are 2s, 4s, 8s, then capped at 10s with jitter, so 14 failures sleep for under
      // 150s in total; one tick past that completes every scheduled retry.
      yield* TestClock.adjust(Duration.seconds(240))
      expect(yield* Fiber.join(fiber)).toBe("recovered")
      expect(calls).toBe(15)
    }),
  )
})

describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new TransportError({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach eisencode.tech. Check the network connection. (getaddrinfo ENOTFOUND eisencode.tech)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })
})
