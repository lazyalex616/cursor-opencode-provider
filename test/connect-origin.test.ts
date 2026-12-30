import { describe, it, expect } from "bun:test"
import { EventEmitter } from "node:events"
import http2 from "node:http2"
import type net from "node:net"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import {
  bidiRunStream,
  buildBaseHeaders,
  cacheHttp2SessionForTests,
  closeCachedHttp2SessionsForTests,
  cursorRunTerminationError,
  fetchAgentUrl,
  frameArrival,
  lastFrameArrival,
  HTTP2_SESSION_MAX_AGE_MS,
  isAllowedAgentHost,
  normalizeAgentRunOrigin,
  resolveAgentOrigin,
  routeHttp2ConnectionsForTests,
  shouldReuseHttp2Session,
  unaryAvailableModels,
  unaryDashboard,
} from "../src/transport/connect.js"
import { createCursor } from "../src/index.js"
import { resetClientVersionCache } from "../src/protocol/client-version.js"
import { encodeFrame, FLAG_END_STREAM } from "../src/protocol/framing.js"
import { CursorProtocolError, CursorTransportError, hostFacingError, retryFailureCause } from "../src/errors.js"
import { useTempHostCache } from "./host-cache.js"

useTempHostCache()

describe("Run inbound queue", () => {
  // An in-memory client stream. Tests emit data even after pause, like a
  // transport delivering an already scheduled chunk or ignoring flow control.
  const origin = "https://agentn.inbound-queue.cursor.sh"
  function mockStream() {
    const events = new EventEmitter()
    return Object.assign(events, {
      pauses: 0, resumes: 0, closed: false, blocked: false, reset: -1,
      writes: 0, rstCode: 0,
      pause() { this.pauses++ },
      resume() { this.resumes++ },
      close(code: number) { this.reset = code; this.closed = true; events.emit("close") },
      end() { this.closed = true; events.emit("close") },
      write() { this.writes++; return !this.blocked },
    })
  }
  function mockClient(request: () => ReturnType<typeof mockStream>) {
    return Object.assign(new EventEmitter(), {
      request,
      ping(cb: () => void) { cb(); return true },
      ref() {}, unref() {}, close() {}, destroy() {},
    })
  }
  async function fixture(signal?: AbortSignal, status = 200) {
    const stream = mockStream()
    const client = mockClient(() => stream)
    cacheHttp2SessionForTests(origin, client as unknown as http2.ClientHttp2Session)
    const run = await bidiRunStream("test", { baseURL: origin, signal })
    stream.emit("response", { ":status": status })
    const read = run.frames()[Symbol.asyncIterator]()
    return { run, stream, read, dispose: () => { run.destroy(); closeCachedHttp2SessionsForTests() } }
  }

  for (const events of [
    ["aborted", "error", "close"], ["error", "aborted", "close"], ["aborted", "close"], ["error", "close"],
  ]) {
    it(`retains a remote reset across ${events.join(" / ")}`, async () => {
      const { run, stream, read, dispose } = await fixture()
      try {
        const cause = Object.assign(new Error("fixture"), { code: "ECONNRESET" })
        const error = Object.assign(new Error("canceled", { cause }), { code: "ERR_HTTP2_STREAM_CANCEL" })
        const terminal: unknown[] = []
        run.onTerminal(event => terminal.push(event))
        const pending = read.next().catch(err => err)
        for (const event of events) {
          // A reset can appear only on close or disappear as the session detaches.
          stream.rstCode = (events.length === 3 ? event === events[0] : event === "close") ? 8 : 0
          stream.emit(event, error)
        }
        const failure = await pending
        expect(failure).toMatchObject({ code: "ERR_HTTP2_STREAM_CANCEL", rstCode: 8, transient: true, replaySafe: true })
        expect(terminal).toEqual([{ kind: "remote-error", error: failure }])
        expect(retryFailureCause(failure)).toContain("HTTP/2 RST 8")
        if (events.includes("error")) {
          expect(failure.cause).toBe(error)
          expect(failure.cause.cause).toBe(cause)
          expect(retryFailureCause(failure)).toContain("ECONNRESET")
        }
      } finally { dispose() }
    })
  }

  for (const aborted of [true, false]) {
    it(`waits for a next-turn CANCEL after response end (aborted=${aborted})`, async () => {
      const { run, stream, read, dispose } = await fixture()
      try {
        const terminal: unknown[] = []
        run.onTerminal(event => terminal.push(event))
        const pending = read.next().catch(error => error)
        stream.emit("end")
        await new Promise<void>(resolve => setImmediate(resolve))
        stream.rstCode = http2.constants.NGHTTP2_CANCEL
        if (aborted) stream.emit("aborted")
        stream.emit("close")
        const failure = await pending
        expect(failure).toMatchObject({ code: "ERR_HTTP2_STREAM_CANCEL", rstCode: 8 })
        expect(terminal).toEqual([{ kind: "remote-error", error: failure }])
      } finally { dispose() }
    })
  }

  it("ends a response without waiting for the request side to close", async () => {
    const { run, stream, dispose } = await fixture()
    try {
      const terminal = new Promise(resolve => run.onTerminal(resolve))
      stream.emit("end")
      expect(await terminal).toEqual({ kind: "remote-clean-close" })
    } finally { dispose() }
  }, 1_000)

  it("does not infer an HTTP/2 reset number from a cancellation", async () => {
    const { stream, read, dispose } = await fixture()
    try {
      stream.emit("aborted")
      stream.emit("close")
      const failure = await read.next().catch(err => err)
      expect(failure.code).toBe("ERR_HTTP2_STREAM_CANCEL")
      expect(retryFailureCause(failure)).not.toContain("RST")
    } finally { dispose() }
  })

  it("preserves the reset and keeps a failed write drain unsafe to replay", async () => {
    const { run, stream, read, dispose } = await fixture()
    try {
      stream.blocked = true
      expect(await run.write(Uint8Array.of(1))).toBe(false)
      const drain = run.waitForDrain!().catch(error => error)
      const cause = Object.assign(new Error("fixture"), { code: "ERR_HTTP2_STREAM_ERROR" })
      stream.rstCode = http2.constants.NGHTTP2_INTERNAL_ERROR
      stream.emit("error", cause)
      stream.emit("close")
      const failure = await drain
      expect(failure).toMatchObject({ code: cause.code, rstCode: http2.constants.NGHTTP2_INTERNAL_ERROR, replaySafe: false })
      expect(failure.cause).toBe(cause)
      expect(await read.next().catch(error => error)).toBe(failure)
    } finally { dispose() }
  })

  it("prefers HTTP errors then gRPC status over remote reset events", async () => {
    for (const status of [503, 200]) {
      const { stream, read, dispose } = await fixture(undefined, status)
      try {
        stream.rstCode = 8
        stream.emit("aborted")
        stream.emit("trailers", { "grpc-status": "14" })
        stream.emit("error", Object.assign(new Error("fixture"), { code: "ERR_HTTP2_STREAM_CANCEL" }))
        stream.emit("close")
        const failure = await read.next().catch(err => err)
        expect(failure).toMatchObject({ origin: "server", transient: true, replaySafe: true })
        if (status === 503) expect(failure.statusCode).toBe(503)
        else expect(failure.grpcStatus).toBe("14")
        expect(retryFailureCause(failure)).not.toContain("ERR_HTTP2_STREAM_CANCEL")
      } finally { dispose() }
    }
  })

  it("does not report its own CANCEL as a remote reset", async () => {
    const abort = new AbortController()
    const { run, stream, read, dispose } = await fixture(abort.signal)
    try {
      const terminal: unknown[] = []
      run.onTerminal(event => terminal.push(event))
      abort.abort()
      stream.rstCode = 8
      stream.emit("aborted")
      stream.emit("error", Object.assign(new Error("fixture"), { code: "ERR_HTTP2_STREAM_CANCEL" }))
      expect((await read.next()).done).toBe(true)
      expect(terminal).toEqual([{ kind: "local-close" }])
    } finally { dispose() }
  })

  it("isolates sibling and replacement streams on a pre-response refusal", async () => {
    const first = mockStream()
    const old = mockStream()
    const replacement = mockStream()
    let opened = 0
    const client = mockClient(() => opened++ === 0 ? first : old)
    const next = mockClient(() => replacement)
    routeHttp2ConnectionsForTests(() => { throw new Error("unexpected connection") })
    cacheHttp2SessionForTests(origin, client as unknown as http2.ClientHttp2Session)
    try {
      const sibling = await bidiRunStream("test", { baseURL: origin })
      first.emit("response", { ":status": 200 })
      first.emit("data", new Uint8Array(256 * 5))
      const run = await bidiRunStream("test", { baseURL: origin })
      try {
        await run.write(Uint8Array.of(9))
        old.rstCode = http2.constants.NGHTTP2_REFUSED_STREAM
        old.emit("close")
        cacheHttp2SessionForTests(origin, next as unknown as http2.ClientHttp2Session)
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(replacement.writes).toBe(1)
        expect(old.listenerCount("data")).toBe(0)
        old.emit("data", Uint8Array.of(0, 255, 255, 255, 255))
        replacement.emit("response", { ":status": 200 })
        replacement.emit("data", encodeFrame(0, Uint8Array.of(4)))
        const read = run.frames()[Symbol.asyncIterator]()
        expect((await read.next()).value.payload).toEqual(Uint8Array.of(4))
        expect(first.pauses).toBe(1)
        expect(first.resumes).toBe(0)
        expect(replacement.pauses).toBe(0)
        replacement.emit("aborted")
        replacement.emit("close")
        const failure = await read.next().catch(err => err)
        expect(failure.code).toBe("ERR_HTTP2_STREAM_CANCEL")
        expect(failure.rstCode).toBeUndefined()
      } finally { run.destroy(); sibling.destroy() }
    } finally {
      routeHttp2ConnectionsForTests()
      closeCachedHttp2SessionsForTests()
    }
  })

  it("resets a paused response when the consumer breaks and then ends the Run", async () => {
    const { run, stream, read, dispose } = await fixture()
    try {
      stream.emit("data", new Uint8Array(260 * 5))
      await read.next()
      await read.return?.()
      run.end()
      expect(stream.reset).toBe(http2.constants.NGHTTP2_CANCEL)
    } finally { dispose() }
  })

  it("does not dispatch an already resolved read after cancellation or a coalesced invalid frame", async () => {
    for (const cancel of [true, false]) {
      const { run, stream, read, dispose } = await fixture()
      try {
        const pending = read.next().catch(error => error)
        await Promise.resolve()
        const frame = encodeFrame(0, Uint8Array.of(1))
        if (cancel) {
          stream.emit("data", frame)
          run.destroy()
          expect((await pending).done).toBe(true)
        } else {
          stream.emit("data", Buffer.concat([frame, Uint8Array.of(0, 255, 255, 255, 255)]))
          expect(await pending).toBeInstanceOf(CursorProtocolError)
        }
      } finally { dispose() }
    }
  })

  it("slows a burst, preserves arrival order through the control and terminal frames, and resumes below low water", async () => {
    const { read, stream, dispose } = await fixture()
    try {
      const start = lastFrameArrival()
      const burst = Array.from({ length: 256 }, (_, i) => encodeFrame(0, Uint8Array.of(i)))
      stream.emit("data", Buffer.concat(burst))
      stream.emit("data", encodeFrame(0, Uint8Array.of(0x3a, 0)))
      stream.emit("data", encodeFrame(FLAG_END_STREAM, Uint8Array.of(123, 125)))
      expect(stream.pauses).toBe(1)
      expect(lastFrameArrival()).toBe(start + 258)
      for (let i = 0; i < 256; i++) {
        const frame = (await read.next()).value
        expect(frame.payload[0]).toBe(i)
        expect(frameArrival(frame)).toBe(start + i + 1)
        if (i < 120) expect(stream.resumes).toBe(0)
      }
      expect(stream.resumes).toBe(1)
      expect((await read.next()).value.payload).toEqual(Uint8Array.of(0x3a, 0))
      expect((await read.next()).value.flags).toBe(FLAG_END_STREAM)
    } finally { dispose() }
  })

  it("applies byte pressure independently and clears a partial frame on cancellation", async () => {
    const abort = new AbortController()
    const { read, stream, run, dispose } = await fixture(abort.signal)
    try {
      stream.emit("data", encodeFrame(0, new Uint8Array(8 * 1024 * 1024)))
      stream.emit("data", Uint8Array.of(0, 0, 0, 0, 2, 1))
      expect(stream.pauses).toBe(1)
      expect(run.partialFrameAt?.()).toBeDefined()
      abort.abort()
      expect(run.partialFrameAt?.()).toBeUndefined()
      expect((await read.next()).done).toBe(true)
      expect(stream.listenerCount("data")).toBe(0)
      expect(stream.resumes).toBe(0)
      expect(stream.reset).toBe(http2.constants.NGHTTP2_CANCEL)
    } finally { dispose() }
  })

  it("unblocks response reads during a stalled upload and keeps queued frames before peer EOF", async () => {
    const { run, stream, read, dispose } = await fixture()
    try {
      stream.emit("data", new Uint8Array(256 * 5))
      expect(stream.pauses).toBe(1)
      stream.blocked = true
      expect(await run.write(Uint8Array.of(1))).toBe(false)
      const drain = run.waitForDrain!().catch(error => error)
      expect(stream.resumes).toBe(1)
      stream.emit("data", Uint8Array.of(0, 0))
      stream.emit("end")
      expect(await drain).toBeInstanceOf(CursorTransportError)
      expect(run.partialFrameAt?.()).toBeUndefined()
      for (let i = 0; i < 256; i++) expect((await read.next()).done).toBe(false)
      expect(await read.next().catch(error => error)).toBeInstanceOf(CursorTransportError)
    } finally { dispose() }
  })

  for (const [name, bytes] of [
    ["oversized header", Uint8Array.of(0, 255, 255, 255, 255)],
    ["uncooperative burst", new Uint8Array(20_000 * 5)],
  ] as const) {
    it(`stops a Run on an ${name} without throwing from the data callback or allowing replay`, async () => {
      const { read, stream, run, dispose } = await fixture()
      try {
        stream.emit("data", bytes)
        expect(run.isClosed()).toBe(true)
        const failure = await read.next().catch(error => error)
        expect(failure).toBeInstanceOf(CursorProtocolError)
        expect(failure.replaySafe).toBe(false)
        expect(failure.transient).toBe(false)
        expect(hostFacingError(failure)).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
        expect(stream.listenerCount("data")).toBe(0)
        expect(stream.reset).toBe(http2.constants.NGHTTP2_CANCEL)
      } finally { dispose() }
    })
  }
})

const INSTALLER_FIXTURE = `var x="https://downloads.cursor.com/lab/2026.07.09-a3815c0/";`

function pendingFetchUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal
    if (!signal) return reject(new Error("missing timeout signal"))
    if (signal.aborted) return reject(signal.reason)
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

describe("resolveAgentOrigin", () => {
  it("requires an explicit resolved agent host", () => {
    expect(() => resolveAgentOrigin("")).toThrow("requires an allowlisted Cursor agent base URL")
  })

  it("uses the origin of an allowlisted Cursor agent host", () => {
    expect(resolveAgentOrigin("https://agentn.us.api5.cursor.sh/agent")).toBe(
      "https://agentn.us.api5.cursor.sh",
    )
  })

  it("keeps distinct allowlisted origins distinct (cache key property)", () => {
    const a = resolveAgentOrigin("https://agentn.us.api5.cursor.sh")
    const b = resolveAgentOrigin("https://agentn.eu.api5.cursor.sh")
    expect(a).not.toBe(b)
  })

  it("rejects non-agent hosts at the transport boundary", () => {
    expect(() => resolveAgentOrigin("https://alt.example:9443/agent")).toThrow(
      "requires an allowlisted Cursor agent base URL",
    )
    expect(() => resolveAgentOrigin("https://127.0.0.1:8443")).toThrow(
      "requires an allowlisted Cursor agent base URL",
    )
  })
})

describe("normalizeAgentRunOrigin", () => {
  it("accepts https origins under *.cursor.sh", () => {
    expect(normalizeAgentRunOrigin("https://agentn.us.api5.cursor.sh")).toBe(
      "https://agentn.us.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("agentn.eu.api5.cursor.sh")).toBe(
      "https://agentn.eu.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agent.api5.cursor.sh")).toBe(
      "https://agent.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agentn.api5.cursor.sh")).toBe(
      "https://agentn.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agent-gcpp-uswest.api5.cursor.sh")).toBe(
      "https://agent-gcpp-uswest.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agent-gcpp-eucentral.api5.cursor.sh")).toBe(
      "https://agent-gcpp-eucentral.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agent-gcpp-apsoutheast.api5.cursor.sh")).toBe(
      "https://agent-gcpp-apsoutheast.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agentn.global.api5lat.cursor.sh")).toBe(
      "https://agentn.global.api5lat.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agentn.global.api5.cursor.sh")).toBe(
      "https://agentn.global.api5.cursor.sh",
    )
  })

  it("strips paths and rejects non-*.cursor.sh hosts and http", () => {
    expect(normalizeAgentRunOrigin("https://evil.example")).toBeNull()
    expect(normalizeAgentRunOrigin("http://agentn.us.api5.cursor.sh")).toBeNull()
    expect(normalizeAgentRunOrigin("https://agentn.us.api5.cursor.sh/extra?a=b#c")).toBe(
      "https://agentn.us.api5.cursor.sh",
    )
    expect(isAllowedAgentHost("agentn.us.api5.cursor.sh")).toBe(true)
    expect(isAllowedAgentHost("agent-gcpp-uswest.api5.cursor.sh")).toBe(true)
    expect(isAllowedAgentHost("evil.example")).toBe(false)
    expect(isAllowedAgentHost("cursor.sh")).toBe(false)
    expect(isAllowedAgentHost("cursor.sh.evil.com")).toBe(false)
  })
})

describe("buildBaseHeaders", () => {
  it("uses the supplied client version", () => {
    const headers = buildBaseHeaders("token", "cli-test-123")
    expect(headers["x-cursor-client-version"]).toBe("cli-test-123")
  })
})

describe("unary JSON transport", () => {
  it("posts once per call and keeps caller headers off GetServerConfig", async () => {
    const realFetch = globalThis.fetch
    const calls: Array<{ url: string; init: RequestInit }> = []
    const options = { apiBaseURL: "https://api.example.test/nested", headers: { "x-fixture": "caller" } }
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit) => {
      if (String(input).includes("cursor.com/install")) return new Response(INSTALLER_FIXTURE)
      calls.push({ url: String(input), init })
      return Response.json({ agentUrlConfig: { agentnUrl: "agentn.us.api5.cursor.sh" } })
    }) as unknown as typeof fetch
    try {
      await unaryAvailableModels("fixture", options)
      await fetchAgentUrl("fixture", options)
      await unaryDashboard("GetFilteredUsageEvents", "fixture", options, { page: 2 })
      expect(calls.map(call => call.url)).toEqual([
        "https://api.example.test/aiserver.v1.AiService/AvailableModels",
        "https://api.example.test/aiserver.v1.ServerConfigService/GetServerConfig",
        "https://api.example.test/aiserver.v1.DashboardService/GetFilteredUsageEvents",
      ])
      expect(calls.map(({ init }) => new Headers(init.headers).get("x-fixture"))).toEqual(["caller", null, "caller"])
      expect(calls.map(({ init }) => JSON.parse(String(init.body)))).toEqual([
        { includeLongContextModels: true, useModelParameters: true, useCloudAgentEffortModes: true },
        { telem_enabled: false },
        { page: 2 },
      ])
      for (const { init } of calls) {
        expect(init.method).toBe("POST")
        expect(new Headers(init.headers).get("accept")).toBe("application/json")
        expect(new Headers(init.headers).get("content-type")).toBe("application/json")
        expect(init.signal).toBeInstanceOf(AbortSignal)
      }
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })
})

describe("unary startup deadlines", () => {
  it("times out a stalled AvailableModels fetch with a sanitized typed error", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      return pendingFetchUntilAbort(init)
    }) as unknown as typeof fetch
    try {
      const error = await unaryAvailableModels("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      expect(error).toBeInstanceOf(CursorTransportError)
      expect(error).toMatchObject({
        code: "CURSOR_AVAILABLE_MODELS_TIMEOUT",
        origin: "transport",
        transient: true,
        replaySafe: true,
      })
      expect(error.message).not.toContain("secret-token")
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("times out stalled AvailableModels and GetServerConfig JSON body reads", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      const response = Response.json({})
      Object.defineProperty(response, "json", {
        value: () => new Promise<never>(() => {}),
      })
      return response
    }) as unknown as typeof fetch
    try {
      const availableModelsError = await unaryAvailableModels("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      const agentUrlError = await fetchAgentUrl("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      expect(availableModelsError).toMatchObject({ code: "CURSOR_AVAILABLE_MODELS_TIMEOUT" })
      expect(agentUrlError).toMatchObject({
        code: "CURSOR_AGENT_URL_TIMEOUT",
        origin: "transport",
        transient: true,
        replaySafe: true,
      })
      expect(availableModelsError.message).not.toContain("secret-token")
      expect(agentUrlError.message).not.toContain("secret-token")
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("times out a stalled GetServerConfig fetch", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      return pendingFetchUntilAbort(init)
    }) as unknown as typeof fetch
    try {
      const error = await fetchAgentUrl("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      expect(error).toBeInstanceOf(CursorTransportError)
      expect(error).toMatchObject({ code: "CURSOR_AGENT_URL_TIMEOUT" })
      expect(error.message).not.toContain("secret-token")
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("times out unary error-body reads that ignore abort", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      const response = new Response("", { status: 503 })
      Object.defineProperty(response, "text", {
        value: () => new Promise<never>(() => {}),
      })
      return response
    }) as unknown as typeof fetch
    try {
      const availableModelsError = await unaryAvailableModels("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      const agentUrlError = await fetchAgentUrl("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      expect(availableModelsError).toMatchObject({ code: "CURSOR_AVAILABLE_MODELS_TIMEOUT" })
      expect(agentUrlError).toMatchObject({ code: "CURSOR_AGENT_URL_TIMEOUT" })
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("rejects invalid unary timeout values before fetching", async () => {
    const realFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      throw new Error("unexpected fetch")
    }) as unknown as typeof fetch
    try {
      for (const request of [
        unaryAvailableModels("secret-token", { timeoutMs: 0 }),
        fetchAgentUrl("secret-token", { timeoutMs: Number.NaN }),
      ]) {
        const error = await request.then(() => undefined, (cause) => cause)
        expect(error).toBeInstanceOf(CursorProtocolError)
        expect(error).toMatchObject({ code: "CURSOR_INVALID_TIMEOUT" })
      }
      expect(calls).toBe(0)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe("Run transport lifecycle", () => {
  it("rotates an otherwise-open shared HTTP/2 session before its maximum age", () => {
    const state = { destroyed: false, closed: false }
    expect(shouldReuseHttp2Session(state, 1_000, 1_000 + HTTP2_SESSION_MAX_AGE_MS - 1)).toBe(true)
    expect(shouldReuseHttp2Session(state, 1_000, 1_000 + HTTP2_SESSION_MAX_AGE_MS)).toBe(false)
    expect(shouldReuseHttp2Session({ destroyed: true, closed: false }, 1_000, 1_001)).toBe(false)
  })

  it("uses response trailers when reporting a remotely ended Run", () => {
    const error = cursorRunTerminationError({
      responseStatus: 200,
      responseHeaders: { "grpc-status": "0" },
      responseTrailers: { "grpc-status": "14", "grpc-message": "upstream unavailable" },
    })
    expect(error.message).toContain("gRPC status 14")
    expect(error.message).toContain("upstream unavailable")
  })

  it("retains HTTP response diagnostics when a Run ends remotely", () => {
    const error = cursorRunTerminationError({
      responseStatus: 503,
      responseHeaders: { ":status": 503, "x-cursor-error": "overloaded" },
    })
    expect(error.message).toContain('"x-cursor-error":"overloaded"')
  })

  it("does not classify bare HTTP 200 EOF as successful completion", () => {
    expect(cursorRunTerminationError({ responseStatus: 200 }).message).toContain(
      "ended before turn_ended",
    )
  })

  it("reports a Run closed once Cursor ends its response, while the request side is still open", async () => {
    const origin = "https://agentn.ended-response-test.cursor.sh"
    const server = http2.createServer()
    const sessions = new Set<http2.ServerHttp2Session>()
    server.on("session", (session) => sessions.add(session))
    server.on("stream", (stream) => {
      stream.on("error", () => {})
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
      stream.end()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const client = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
    client.on("error", () => {})
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => resolve())
      client.once("error", reject)
    })
    const savedClientVersion = process.env.CURSOR_CLIENT_VERSION
    process.env.CURSOR_CLIENT_VERSION = "cli-ended-response-test"
    resetClientVersionCache()
    cacheHttp2SessionForTests(origin, client)
    try {
      const run = await bidiRunStream("token", { baseURL: origin })
      // A Run waiting on the host is kept when Cursor ends it, and can be asked
      // at that moment, before the stream has closed, whether it takes writes.
      const closedAtEnd = new Promise<boolean>((resolve) => run.onTerminal(() => resolve(run.isClosed())))
      try {
        for await (const _ of run.frames()) { /* Cursor sends nothing before ending */ }
      } catch { /* a bare end is not a finished turn */ }
      expect(await closedAtEnd).toBe(true)
      expect(run.isClosed()).toBe(true)
      let failure: unknown
      try {
        await run.write(Uint8Array.of(0, 0, 0, 0, 0))
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(CursorTransportError)
      run.destroy()
    } finally {
      closeCachedHttp2SessionsForTests()
      for (const session of sessions) session.destroy()
      await new Promise((resolve) => server.close(resolve))
      if (savedClientVersion === undefined) delete process.env.CURSOR_CLIENT_VERSION
      else process.env.CURSOR_CLIENT_VERSION = savedClientVersion
      resetClientVersionCache()
    }
  })

  it("advertises only the response compression it can decode", async () => {
    const origin = "https://agentn.accept-encoding-test.cursor.sh"
    const server = http2.createServer()
    const sessions = new Set<http2.ServerHttp2Session>()
    server.on("session", (session) => sessions.add(session))
    const requestHeaders = new Promise<http2.IncomingHttpHeaders>((resolve) => {
      server.on("stream", (stream, headers) => {
        stream.on("error", () => {})
        stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
        resolve(headers)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const client = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
    client.on("error", () => {})
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => resolve())
      client.once("error", reject)
    })
    const savedClientVersion = process.env.CURSOR_CLIENT_VERSION
    process.env.CURSOR_CLIENT_VERSION = "cli-accept-encoding-test"
    resetClientVersionCache()
    cacheHttp2SessionForTests(origin, client)
    try {
      const run = await bidiRunStream("token", { baseURL: origin })
      const headers = await requestHeaders
      run.destroy()
      expect(headers[":path"]).toBe("/agent.v1.AgentService/Run")
      expect(headers["connect-accept-encoding"]).toBe("gzip")
    } finally {
      closeCachedHttp2SessionsForTests()
      for (const session of sessions) session.destroy()
      await new Promise((resolve) => server.close(resolve))
      if (savedClientVersion === undefined) delete process.env.CURSOR_CLIENT_VERSION
      else process.env.CURSOR_CLIENT_VERSION = savedClientVersion
      resetClientVersionCache()
    }
  })
})

describe("explicit agent Run host overrides", () => {
  it("rejects non-*.cursor.sh hosts before opening a Run stream", async () => {
    const model = createCursor({
      name: "cursor",
      accessToken: "token",
      agentBaseURL: "https://evil.example",
    }).languageModel("cursor-test")

    await expect(
      model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      } as LanguageModelV3CallOptions),
    ).rejects.toThrow("Invalid Cursor agent base URL override")
  })

  it("surfaces GetServerConfig failure from the model call", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      if (url.includes("GetServerConfig")) {
        throw new Error("config down")
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    try {
      const model = createCursor({
        name: "cursor",
        accessToken: "token",
        retry: { maxAttempts: 1 },
      }).languageModel("cursor-test")

      await expect(
        model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        } as LanguageModelV3CallOptions),
      ).rejects.toThrow("获取服务地址时网络请求失败（GetServerConfig）")
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("retains unary HTTP status text and response bodies", async () => {
    const realFetch = globalThis.fetch
    const responseBody = `${"x".repeat(200)}-truncated`
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      if (url.includes("AvailableModels") || url.includes("GetServerConfig")) {
        return new Response(responseBody, { status: 503, statusText: "Service Unavailable" })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    try {
      const expectHttpDiagnostics = async (request: Promise<unknown>) => {
        try {
          await request
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          expect(message).toContain(`Service Unavailable - ${responseBody.slice(0, 200)}`)
          expect(message).not.toContain(responseBody.slice(200))
          return
        }
        throw new Error("expected request to fail")
      }

      await expectHttpDiagnostics(unaryAvailableModels("token"))
      await expectHttpDiagnostics(fetchAgentUrl("token"))
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })
})
