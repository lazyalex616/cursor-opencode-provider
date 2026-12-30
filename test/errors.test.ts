import { describe, expect, it } from "bun:test"
import { APICallError } from "@ai-sdk/provider"
import {
  CursorAuthError,
  CursorContentRefusalError,
  CursorProtocolError,
  CursorRetryExhaustedError,
  CursorServerError,
  CursorTransportError,
  cursorGrpcError,
  cursorHttpError,
  hostFacingError,
  hostRetryError,
  noProgressResumeError,
  retryFailureCause,
  retrySuppressedError,
  sanitizeHostTerminalMessage,
  toCursorProviderError,
} from "../src/errors.js"
import { connectFrameError, resolveRetryPolicy } from "../src/language-model.js"
import { MAX_RUN_BYTES, requestBudget } from "../src/attachment-limits.js"

describe("Cursor provider errors", () => {
  // OpenCode 2.6.6's AISDK failure() recreates a Response from responseBody
  // or data on status-bearing errors. It does not forward the SDK message.
  async function response(error: Error) {
    const host = hostFacingError(error)
    if (!APICallError.isInstance(host) || !host.statusCode) throw new Error("Missing HTTP failure")
    const body = new Response(host.responseBody ?? JSON.stringify(host.data), {
      status: host.statusCode, headers: host.responseHeaders,
    })
    expect(body.headers.get("x-should-retry")).toBe("false")
    expect(host.isRetryable).toBe(false)
    expect(host.cause).toBe(error)
    return (await body.json() as { error: { message: string; code?: string } }).error
  }

  it("keeps actionable key rejection and sign-in advice through the OpenCode response adapter", async () => {
    const message = "Grok Build rejected the API key (HTTP 401); create a new key and sign in with it"
    expect(await response(new CursorAuthError(message, { statusCode: 401, code: "api_key_rejected" })))
      .toEqual({ message })
    expect((await response(new CursorAuthError(undefined, { statusCode: 403 }))).message)
      .toContain("reauthenticate")
    expect((await response(new CursorAuthError("unexpected", { code: "session_expired" }))).message)
      .toContain("sign in")
  })

  it("does not persist upstream text, private request data or a nested auth exception in response bodies", async () => {
    const secret = "private-fixture-token"
    const login = new CursorAuthError(`Grok Build login could not be loaded (Bearer ${secret})`, {
      cause: new Error(`Authorization: ${secret}`),
    })
    const upstream = new CursorServerError(`Your team has reached its usage limit. ${secret}`, {
      code: "resource_exhausted", transient: false, replaySafe: false, retryable: false,
    })
    const rejected = new CursorContentRefusalError(`This prompt contains ${secret}`, "unauthenticated")
    expect(hostFacingError(login).message).not.toContain(secret)
    expect(hostFacingError(rejected).message).not.toContain(secret)
    for (const failure of [login, upstream, rejected, retrySuppressedError(upstream, "after a write", 1, 3)]) {
      const result = await response(failure)
      expect(result.message.length).toBeGreaterThan(10)
      expect(JSON.stringify(result)).not.toContain(secret)
    }
    expect((await response(upstream)).message).toContain("team")
    expect(await response(rejected)).toMatchObject({ code: "content_filter" })
    expect(hostFacingError(rejected)).toMatchObject({ data: { error: { code: "content_filter" } }, statusCode: 400 })
  })

  it("keeps terminal safeguards and byte-limit advice distinct from account exhaustion", async () => {
    const limit = connectFrameError(JSON.stringify({ error: { code: "internal", message: "video exceeds maximum size 15728640 bytes" } }))
    expect((await response(limit)).message).toContain("Inline video exceeds the server limit of 15728640 bytes")
    const failed = new CursorProtocolError("private detail", { code: "CURSOR_HELD_QUEUE_LIMIT", retryable: false })
    expect((await response(failed)).message).toContain("Check completed tools")
    expect((await response(retrySuppressedError(cursorHttpError("request", 503), "after a tool", 1, 3))).message)
      .toContain("已停止自动重试")
    const retry = hostFacingError(hostRetryError(new CursorTransportError("interrupted"))) as APICallError
    expect(retry.responseBody).toBeUndefined()
    expect(retry.statusCode).toBeUndefined()
    expect(retry.responseHeaders?.["x-should-retry"]).toBe("true")
  })

  it("keeps the real upstream status and cause chain on all retry stops without exposing private text", async () => {
    const raw = new Error("HTTP 503 private-fixture")
    const cause = toCursorProviderError(raw)
    expect(cause.cause).toBe(raw)
    for (const [failure, hint] of [
      [retrySuppressedError(cause, "private-fixture", 2, 4), "第 2 次尝试"],
      [noProgressResumeError(cause, 2), "已尝试恢复 2 次"],
      [new CursorRetryExhaustedError(4, cause), "已尝试 4 次"],
    ] as const) {
      const host = hostFacingError(failure)
      expect(failure.cause).toBe(cause)
      expect(host.message).toBe((await response(failure)).message)
      expect(host.message).toContain(hint)
      expect(host.message.replaceAll("\u2060", "")).toContain("HTTP 503")
      expect(host.message).not.toMatch(/private-fixture|HTTP 400|503|已执行/)
    }
  })

  it("identifies the failed phase and a nested socket failure without rearming host retries", async () => {
    const socket = Object.assign(new Error("private-fixture"), { code: "ECONNRESET" })
    const cause = new CursorTransportError("private-fixture", { transient: true, replaySafe: false, cause: socket })
    for (const [reason, stage] of [
      ["while opening the Run", "发送请求"],
      ["while opening the replacement Run", "重新连接"],
      ["while delivering a background shell result", "处理后台命令结果"],
      ["after visible output or stateful server activity", "接收回复"],
    ] as const) {
      const { message } = await response(retrySuppressedError(cause, reason, 1, 3))
      expect(message).toContain(stage)
      expect(message).toContain("核对工具记录")
      expect(message.replaceAll("\u2060", "")).toContain("连接被重置（ECONNRESET）")
      expect(message).not.toMatch(/private-fixture|ECONNRESET|HTTP 400/)
    }
  })

  it("renders only verified diagnostic fields and distinguishes timeouts, load and upstream errors", async () => {
    expect(retryFailureCause(cursorGrpcError("request", 14))).toBe("服务暂时不可用（gRPC 14）")
    expect(retryFailureCause(cursorGrpcError("request", "DEADLINE-EXCEEDED"))).toContain("服务端处理超时")
    expect(retryFailureCause(cursorGrpcError("request", 8, { cursorError: 41 }))).toContain("服务端负载过高")
    expect(retryFailureCause(cursorGrpcError("request", 8, { cursorError: 57 }))).toContain("上游模型服务出错")
    expect(retryFailureCause(cursorGrpcError("request", 8, { cursorError: 9 }))).toContain("请求频率或用量受限")
    const timeout = new CursorTransportError("private-fixture", { code: "CURSOR_SEMANTIC_IDLE_TIMEOUT", transient: true, replaySafe: true })
    expect(retryFailureCause(timeout)).toContain("等待模型回复超时")
    for (const code of ["constructor", "private-fixture"]) {
      const cause = cursorGrpcError("private-fixture", code, { code })
      const { message } = await response(new CursorRetryExhaustedError(2, cause))
      expect(message).toContain("没有可识别的错误码")
      expect(message).not.toMatch(/private-fixture|constructor|400/)
    }
  })

  it("distinguishes the transport failure from the reason replay could repeat work", async () => {
    const cause = cursorGrpcError("private-fixture", "unavailable", { code: "capacity_limit" })
    for (const [barrier, detail] of [
      ["non-control-exec", "无法确认工具是否已执行"],
      ["display-tool-lifecycle", "无法确认工具是否已执行"],
      ["stateful-interaction", "无法确认新消息或操作结果是否已保存"],
      ["unknown-or-malformed-frame", "本轮有服务消息无法核实"],
      ["undecodable-frame", "本轮有部分响应无法解码"],
      ["unmatched-tool-abort", "工具取消通知"],
      ["frame-event-overflow", "响应记录过多"],
    ] as const) {
      const error = retrySuppressedError(cause, "after visible output or stateful server activity", 2, 3, barrier)
      const { message } = await response(error)
      expect(message).toContain(detail)
      expect(message.replaceAll("\u2060", "")).toContain("服务暂时繁忙或容量受限（capacity_limit，gRPC unavailable）")
      expect(message).not.toMatch(/private-fixture|unavailable|HTTP 400|工具已经执行/)
    }
  })

  it("separates a cancelled stream from an earlier unknown event without blaming the last response", async () => {
    const cause = new CursorTransportError("private-fixture", {
      transient: true, replaySafe: false, code: "ERR_HTTP2_STREAM_CANCEL", rstCode: 8,
    })
    const error = retrySuppressedError(cause, "after visible output or stateful server activity", 1, 3, "unknown-or-malformed-frame")
    const { message } = await response(error)
    expect(message.replaceAll("\u2060", "")).toContain("响应流被取消（ERR_HTTP2_STREAM_CANCEL，HTTP/2 RST 8）")
    expect(message).toContain("本轮有服务消息无法核实")
    expect(message).toContain("核对工具记录")
    expect(message).not.toMatch(/收到了无法识别的响应|private-fixture|HTTP 400/)
  })

  it("retains inner resets and local timeout intervals without printing transport addresses", () => {
    const reset = new CursorTransportError("private-fixture", {
      transient: true, replaySafe: true, code: "ERR_HTTP2_STREAM_CANCEL", rstCode: 8,
    })
    const blocked = new CursorTransportError("private-fixture", {
      transient: false, replaySafe: false, code: "CURSOR_WRITE_BACKPRESSURE", cause: reset,
    })
    const failure = retrySuppressedError(blocked, "while opening the Run", 1, 2)
    expect(retryFailureCause(failure)).toBe("响应流被取消（CURSOR_WRITE_BACKPRESSURE，ERR_HTTP2_STREAM_CANCEL，HTTP/2 RST 8）")
    const timeout = new CursorTransportError("Cursor Run sent no frames for 600000ms", {
      code: "CURSOR_SEMANTIC_IDLE_TIMEOUT", transient: true, replaySafe: true,
    })
    expect(retryFailureCause(new CursorRetryExhaustedError(2, timeout))).toBe("等待模型回复超时（CURSOR_SEMANTIC_IDLE_TIMEOUT，600 秒）")
    const connect = new CursorTransportError("HTTP/2 connect to https://private-fixture timed out after 15000ms")
    expect(retryFailureCause(connect)).toBe("网络连接超时（15 秒）")
    const offline = new CursorTransportError("Grok Build stayed unreachable for 2 minutes", {
      transient: true, replaySafe: true, code: "ENETUNREACH", cause: new CursorTransportError("AvailableModels network request failed"),
    })
    expect(retryFailureCause(offline)).toBe("网络不可达（已离线 2 分钟，ENETUNREACH，AvailableModels）")
  })

  it("classifies auth, server, and transport failures without response payloads", () => {
    expect(cursorHttpError("request failed:", 401)).toBeInstanceOf(CursorAuthError)
    expect(cursorHttpError("request failed:", 429)).toMatchObject({
      origin: "server",
      transient: true,
      replaySafe: true,
    })
    expect(cursorGrpcError("request failed:", "unavailable")).toMatchObject({
      origin: "server",
      transient: true,
    })
    expect(toCursorProviderError(Object.assign(new Error("reset"), { code: "ECONNRESET" }), {
      replaySafe: true,
    })).toBeInstanceOf(CursorTransportError)
  })

  it("does not treat bare TypeError configuration failures as transient", () => {
    expect(toCursorProviderError(new TypeError("Invalid URL"), {
      replaySafe: true,
    })).toBeInstanceOf(CursorProtocolError)
  })

  it("recognizes a decoded readMaxBytes refusal, stops retries and isolates the learned ceiling", async () => {
    const scope = "isolated-lab"
    const message = "message is larger than configured readMaxBytes 16777216 after decompression"
    const error = connectFrameError(JSON.stringify({ error: { code: "resource_exhausted", message } }),
      { scope, bytes: 22_311_804 })
    expect(error).toMatchObject({ code: "out_of_range", retryable: false, transient: false })
    expect((await response(error)).message).toContain("16777216")
    expect(requestBudget(scope, MAX_RUN_BYTES)).toBe(16_777_216)
    expect(requestBudget(scope, 2048)).toBe(2048)
    expect(requestBudget("other", MAX_RUN_BYTES)).toBe(MAX_RUN_BYTES)
    expect(requestBudget(scope, MAX_RUN_BYTES, Date.now() + 601_000)).toBe(MAX_RUN_BYTES)
    connectFrameError(JSON.stringify({ error: { code: "resource_exhausted", message: "team quota exhausted" } }),
      { scope, bytes: 22_311_804 })
    expect(requestBudget(scope, MAX_RUN_BYTES)).toBe(MAX_RUN_BYTES)
  })

  it("strictly bounds retry policy options", () => {
    expect(resolveRetryPolicy(undefined)).toEqual({
      maxAttempts: undefined,
      baseDelayMs: 500,
      maxDelayMs: 8_000,
    })
    expect(() => resolveRetryPolicy({ maxAttempts: 0 })).toThrow()
    expect(() => resolveRetryPolicy({ maxAttempts: 11 })).toThrow()
    expect(() => resolveRetryPolicy({ baseDelayMs: 10, maxDelayMs: 5 })).toThrow()
    expect(() => resolveRetryPolicy({ typo: 1 } as any)).toThrow()
  })

  it("decodes and caps protobuf RetryInfo delays", () => {
    const failure = connectFrameError(JSON.stringify({
      error: {
        code: "resource_exhausted",
        details: [
          // google.rpc.RetryInfo{retry_delay: Duration{seconds:45}}
          { type: "google.rpc.RetryInfo", value: "CgIILQ==" },
        ],
      },
    }))
    expect(failure).toMatchObject({ transient: true, retryAfterMs: 30_000 })
  })

  it("uses the shared gRPC retry classification for Connect envelopes", () => {
    for (const code of ["resource_exhausted", "internal"]) {
      expect(connectFrameError(JSON.stringify({ error: { code } }))).toMatchObject({
        code,
        transient: true,
        replaySafe: true,
      })
    }
  })

  it("shows Cursor's ErrorDetails and hands a non-retryable verdict to the host as a 4xx APICallError", () => {
    const failure = connectFrameError(JSON.stringify({
      error: {
        code: "invalid_argument",
        message: "Error",
        details: [{
          type: "aiserver.v1.ErrorDetails",
          // ErrorDetails{error:13, details{title, detail, is_retryable:false, analytics}, is_expected:true}
          value: "CA0SlgEKHFJlcXVlc3QgYmxvY2tlZCBieSBBbnRocm9waWMSXVdlIGFyZSB1bmFibGUgdG8gY29tcGxldGUgdGhpcyByZXF1ZXN0IGJlY2F1c2UgaXQgd2FzIGJsb2NrZWQgdW5kZXIgQW50aHJvcGljJ3MgVXNhZ2UgUG9saWN5LiAAUhUKE2N5YmVyX3BvbGljeV9yZXZpZXcYAQ",
        }],
      },
    }))
    const message = "Grok Build API error (code=invalid_argument): Request blocked by Anthropic " +
      "We are unable to complete this request because it was blocked under Anthropic's Usage Policy."
    expect(failure).toMatchObject({ message, code: "invalid_argument", transient: false, retryable: false })

    const host = hostFacingError(failure)
    expect(APICallError.isInstance(host)).toBe(true)
    expect(JSON.parse((host as APICallError).responseBody!).error.message).toContain("Request blocked by Anthropic")
    expect(host).toMatchObject({
      message,
      statusCode: 400,
      isRetryable: false,
      responseHeaders: { "x-should-retry": "false" },
    })
    expect((host as APICallError).cause).toBe(failure)
  })

  it("keeps a non-retryable verdict on codes whose HTTP status reads as retryable", () => {
    // ErrorDetails{details{title:"Limit", is_retryable:false}}
    const value = Buffer.from([0x12, 0x09, 0x0a, 0x05, ...Buffer.from("Limit"), 0x20, 0x00]).toString("base64")
    // OpenCode 1.x retries any status >= 500, so 5xx codes are reported as 400.
    for (const [code, statusCode] of [["resource_exhausted", 429], ["internal", 400], ["aborted", 409], ["constructor", 400]] as const) {
      const failure = connectFrameError(JSON.stringify({
        error: { code, details: [{ type: "aiserver.v1.ErrorDetails", value }] },
      }))
      expect(failure).toMatchObject({ transient: false, retryable: false })
      expect(hostFacingError(failure)).toMatchObject({
        statusCode,
        isRetryable: false,
        responseHeaders: { "x-should-retry": "false" },
      })
    }
  })

  it("keeps OpenCode 1.x from retrying a non-retryable verdict through its message text", () => {
    // OpenCode 1.19 SessionRetry retries any APIError whose message matches these,
    // even with isRetryable false (upstream packages/opencode/src/session/retry.ts).
    const opencode1Retries = (message: string) => [
      /429|500|502|503|504|524/i,
      /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
      /overloaded|service unavailable|internal error|server error|provider returned error/i,
      /terminated|fetch failed|network[-_\s]error|connection error|socket hang up|econnreset|etimedout/i,
      /try your request again|retry your request|resource exhausted|resource_exhausted/i,
      /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i,
    ].some((pattern) => pattern.test(message))
    // ErrorDetails{details{title, detail, is_retryable:false}}, shaped like a live usage-limit refusal.
    const title = Buffer.from("You've hit your usage limit")
    const detail = Buffer.from("Saved $1500 on the 500k tier. Rate limit: try again later.")
    const inner = Buffer.from([0x0a, title.length, ...title, 0x12, detail.length, ...detail, 0x20, 0x00])
    const value = Buffer.from([0x12, inner.length, ...inner]).toString("base64")
    const failure = connectFrameError(JSON.stringify({
      error: { code: "resource_exhausted", details: [{ type: "aiserver.v1.ErrorDetails", value }] },
    }))
    expect(failure).toMatchObject({ code: "resource_exhausted", retryable: false })
    expect(opencode1Retries(failure.message)).toBe(true)

    const host = hostFacingError(failure) as APICallError
    expect(host).toMatchObject({ statusCode: 429, isRetryable: false })
    expect(opencode1Retries(host.message)).toBe(false)
    expect(host.message.toLowerCase()).not.toMatch(/exhausted|unavailable/)
    expect(host.message.replaceAll("\u2060", "")).toBe(
      "Grok Build API error (code=capacity_limit): You've hit your usage limit " +
        "Saved $1500 on the 500k tier. Rate limit: try again later.",
    )
    expect(sanitizeHostTerminalMessage("Request blocked by Anthropic")).toBe("Request blocked by Anthropic")
  })

  it("reports a resource_exhausted reason other than a limit as a final server error, not a 429", () => {
    // ErrorDetails{error #1, details #2{title #1, is_retryable #4}}
    const exhausted = (error: number, retryable?: boolean) => {
      const title = Buffer.from("Stop")
      const details = [0x0a, title.length, ...title, ...(retryable === undefined ? [] : [0x20, retryable ? 1 : 0])]
      const value = Buffer.from([...(error ? [0x08, error] : []), 0x12, details.length, ...details]).toString("base64")
      return connectFrameError(JSON.stringify({
        error: { code: "resource_exhausted", details: [{ type: "aiserver.v1.ErrorDetails", value }] },
      }))
    }
    const final = { isRetryable: false, responseHeaders: { "x-should-retry": "false" } }

    // PROVIDER_ERROR ends the turn at once.
    const provider = exhausted(57, false)
    expect(provider).toMatchObject({ code: "resource_exhausted", cursorError: 57, retryable: false })
    expect(hostFacingError(provider)).toMatchObject({ ...final, statusCode: 400 })

    // High Load (RESOURCE_EXHAUSTED) is retried, and ends the turn once retrying stops.
    const highLoad = exhausted(41, true)
    expect(hostFacingError(highLoad)).toBe(highLoad)
    const stopped = [
      new CursorRetryExhaustedError(4, highLoad),
      retrySuppressedError(highLoad, "after visible output", 1, 4),
      noProgressResumeError(highLoad, 2),
    ]
    expect(stopped.map(failure => [failure.cursorError, (hostFacingError(failure) as APICallError).statusCode]))
      .toEqual(stopped.map(() => [41, 400]))
    expect(hostRetryError(highLoad).cursorError).toBe(41)

    // Usage, rate, plan and pricing limits, and a reason Cursor left unnamed or
    // gave only as text, still read as a limit.
    const limits = [7, 8, 9, 10, 14, 22, 23, 28, 34, 44, 45, 50, 51, 67, 0, 29, 52]
    expect(limits.map(error => (hostFacingError(exhausted(error, false)) as APICallError).statusCode))
      .toEqual(limits.map(() => 429))
    expect(exhausted(0, false).cursorError).toBeUndefined()
  })

  it("follows Cursor CLI's verdict for error codes, required actions and permission_denied", () => {
    // Hand-encoded ErrorDetails{error #1, details #2{title #1, is_retryable #4,
    // analytics_metadata #10{action_required #1}}} per aiserver.v1.
    const text = (field: number, value: string) => [(field << 3) | 2, value.length, ...Buffer.from(value)]
    const nested = (field: number, bytes: number[]) => [(field << 3) | 2, bytes.length, ...bytes]
    const errorFor = (code: string, error: number, options: { retryable?: boolean; action?: string } = {}) => {
      const details = nested(2, [
        ...text(1, "Stop"),
        ...(options.retryable === undefined ? [] : [0x20, options.retryable ? 1 : 0]),
        ...(options.action ? nested(10, text(1, options.action)) : []),
      ])
      const value = Buffer.from([...(error ? [0x08, error] : []), ...details]).toString("base64")
      return connectFrameError(JSON.stringify({
        error: { code, details: [{ type: "aiserver.v1.ErrorDetails", value }] },
      }))
    }
    // Cursor CLI ends the request on usage/rate limits, login, pricing and API-key
    // errors and on cancellation, even when is_retryable says true.
    const terminalCodes = [51, 50, 10, 67, 2, 44, 1, 30, 21, 35]
    expect(terminalCodes.filter(error => errorFor("resource_exhausted", error, { retryable: true }).retryable !== false))
      .toEqual([])
    expect(errorFor("internal", 0, { retryable: true, action: "upgrade" }).retryable).toBe(false)
    expect(errorFor("internal", 29).retryable).toBe(false)
    expect(errorFor("internal", 29, { retryable: true })).toMatchObject({ retryable: true, transient: true })
    expect(errorFor("internal", 13)).toMatchObject({ transient: true })
    expect(errorFor("internal", 13).retryable).toBeUndefined()
    expect(errorFor("permission_denied", 0, { retryable: true })).toMatchObject({ retryable: true })
    expect(errorFor("canceled", 0).retryable).toBe(false)

    const denied = connectFrameError(JSON.stringify({ error: { code: "permission_denied" } }))
    expect(denied).toBeInstanceOf(CursorServerError)
    expect(denied).toMatchObject({ code: "permission_denied", retryable: false, transient: false })
    expect(hostFacingError(denied)).toMatchObject({ statusCode: 403, isRetryable: false })

    const final = hostFacingError(errorFor("unknown", 29)) as APICallError
    expect(final).toMatchObject({ statusCode: 400, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
    expect((final.cause as CursorServerError).code).toBe("unknown")
  })

  it("ends the turn on an authentication failure as Cursor CLI does", () => {
    const expired = connectFrameError(JSON.stringify({ error: { code: "unauthenticated" } }))
    expect(expired).toBeInstanceOf(CursorAuthError)
    expect(hostFacingError(expired)).toMatchObject({
      statusCode: 401,
      isRetryable: false,
      responseHeaders: { "x-should-retry": "false" },
    })
    expect(hostFacingError(new CursorAuthError(undefined, { statusCode: 403 }))).toMatchObject({ statusCode: 403 })
  })

  it("obeys an explicit retryable verdict and keeps other errors unchanged for the host", () => {
    // ErrorDetails{details{title:"Busy", is_retryable:true}}
    const value = Buffer.from([0x12, 0x08, 0x0a, 0x04, ...Buffer.from("Busy"), 0x20, 0x01]).toString("base64")
    const failure = connectFrameError(JSON.stringify({
      error: { code: "failed_precondition", details: [{ type: "aiserver.v1.ErrorDetails", value }] },
    }))
    expect(failure).toMatchObject({
      message: "Grok Build API error (code=failed_precondition): Busy",
      transient: true,
      retryable: true,
    })
    expect(hostFacingError(failure)).toBe(failure)

    const plain = connectFrameError(JSON.stringify({ error: { code: "invalid_argument" } }))
    expect(plain).toMatchObject({ message: "Grok Build API error (code=invalid_argument)", transient: false })
    expect(plain.retryable).toBeUndefined()
    expect(hostFacingError(plain)).toBe(plain)
  })

  it("ignores undecodable ErrorDetails", () => {
    const failure = connectFrameError(JSON.stringify({
      error: { code: "internal", details: [{ type: "aiserver.v1.ErrorDetails", value: "EgX/" }] },
    }))
    expect(failure).toMatchObject({ message: "Grok Build API error (code=internal)", transient: true })
    expect(failure.retryable).toBeUndefined()
  })

  it("preserves structured server diagnostics without exposing a cause message", () => {
    const failure = new CursorServerError("Grok Build API error (code=unavailable)", {
      transient: true,
      replaySafe: true,
      code: "unavailable",
      retryAfterMs: 500,
      cause: new Error("private backend detail"),
    })
    expect(failure.message).not.toContain("private backend detail")
    expect(failure).toMatchObject({ code: "unavailable", retryAfterMs: 500 })
  })

  it("strips OpenCode SessionRetry trigger words from terminal host messages", () => {
    expect(JSON.stringify(sanitizeHostTerminalMessage("bad\rate limit"))).not.toContain("rate limit")
    expect(sanitizeHostTerminalMessage("first\nsecond")).toBe("first\nsecond")
    expect(sanitizeHostTerminalMessage("Grok Build API error (code=unavailable)")).toBe(
      "Grok Build API error (code=capacity_limit)",
    )
    expect(sanitizeHostTerminalMessage("resource_exhausted / overloaded")).toBe(
      "capacity_limit / capacity_limit",
    )

    const last = new CursorServerError("Grok Build API error (code=unavailable)", {
      transient: true,
      replaySafe: true,
      code: "unavailable",
      grpcStatus: "unavailable",
    })
    const exhausted = new CursorRetryExhaustedError(3, last)
    expect(exhausted.transient).toBe(false)
    expect(exhausted.code).toBe("unavailable")
    expect(exhausted.grpcStatus).toBe("unavailable")
    expect(exhausted.message.toLowerCase()).not.toMatch(/unavailable|exhausted/)
    expect(exhausted.message).toContain("capacity_limit")

    const suppressed = retrySuppressedError(
      last,
      "after visible output or stateful server activity",
      1,
      3,
    )
    expect(suppressed.transient).toBe(false)
    expect(suppressed.code).toBe("unavailable")
    expect(suppressed.message.toLowerCase()).not.toMatch(/unavailable|exhausted/)
    expect(suppressed.message).toContain("automatic retry unsafe")
  })

  it("projects spent and unsafe retries as terminal even when their cause was an HTTP 503", () => {
    const last = cursorHttpError("Cursor request failed:", 503)
    const failures = [
      new CursorRetryExhaustedError(3, last),
      retrySuppressedError(last, "after visible output", 1, 3),
    ]
    expect(failures.map(failure => {
      const host = hostFacingError(failure) as APICallError
      return {
        statusCode: failure.statusCode,
        transient: failure.transient,
        retryable: failure.retryable,
        hostInstance: APICallError.isInstance(host),
        hostStatus: host.statusCode ?? null,
        hostRetryable: host.isRetryable ?? null,
        hostShouldRetry: host.responseHeaders?.["x-should-retry"] ?? null,
        sameCause: host.cause === failure,
        mentions503: host.message.includes("503"),
      }
    })).toEqual(failures.map(() => ({
      statusCode: 503,
      transient: false,
      retryable: false,
      hostInstance: true,
      hostStatus: 400,
      hostRetryable: false,
      hostShouldRetry: "false",
      sameCause: true,
      mentions503: false,
    })))
  })

  it("preserves the same diagnostics without inheriting a retry verdict", () => {
    const details = {
      statusCode: 503, grpcStatus: 14, rstCode: 2, code: "unavailable", cursorError: 41, retryAfterMs: 1500,
    }
    const cause = new CursorTransportError("Interrupted", {
      ...details, transient: true, replaySafe: true, retryable: true, hostRetryable: true,
    })
    const allowed = hostRetryError(cause)
    const suppressed = retrySuppressedError(cause, "after a tool call", 1, 3)
    for (const error of [allowed, suppressed]) {
      expect(error).toMatchObject({ ...details, transient: false, replaySafe: false })
      expect(error.cause).toBe(cause)
    }
    expect(allowed.hostRetryable).toBe(true)
    expect(allowed.retryable).toBeUndefined()
    expect(suppressed.hostRetryable).toBeUndefined()
    expect(suppressed.retryable).toBe(false)
  })

  it("lets the host retry a turn that only showed output, as Cursor CLI resends the action", () => {
    const cause = new CursorTransportError("Cursor Run transport interrupted", {
      transient: true,
      replaySafe: false,
      code: "NGHTTP2_INTERNAL_ERROR",
      retryAfterMs: 1_500,
    })
    const failure = hostRetryError(cause)
    expect(failure).toMatchObject({ hostRetryable: true, transient: false, replaySafe: false })
    expect(failure.retryable).toBeUndefined()
    const host = hostFacingError(failure)
    expect(APICallError.isInstance(host)).toBe(true)
    // No status: OpenCode 2 then treats it as a transport failure and honours the header.
    expect(host).toMatchObject({
      statusCode: undefined,
      isRetryable: true,
      responseHeaders: { "x-should-retry": "true", "retry-after-ms": "1500" },
    })
    expect((host as APICallError).cause).toBe(failure)
    expect(host.message).toContain("在保存进度前中断了回复")
    const opening = hostFacingError(hostRetryError(cursorHttpError("private-fixture", 503), true))
    expect(opening.message).toContain("未能发起请求")
    expect(opening.message).toContain("HTTP 503")
    expect(opening.message).not.toContain("private-fixture")
  })

  it("ends the turn after resumes that made no progress, as Cursor CLI does", () => {
    const cause = new CursorTransportError("Cursor Run transport interrupted", { transient: true, replaySafe: false })
    const host = hostFacingError(noProgressResumeError(cause, 2))
    expect(APICallError.isInstance(host)).toBe(true)
    expect(host).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
    expect(host.message).toContain("已尝试恢复 2 次")
  })
})
