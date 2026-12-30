import { APICallError } from "@ai-sdk/provider"
import type { ReplayBarrierReason } from "./replay-safety.js"

export type CursorErrorOrigin =
  | "local-cancel"
  | "transport"
  | "server"
  | "protocol"
  | "auth"

export type CursorErrorDiagnostics = {
  statusCode?: number
  grpcStatus?: number | string
  rstCode?: number
  code?: string
  /** Cursor's named reason, `aiserver.v1.ErrorDetails.error`; absent when it named none. */
  cursorError?: number
  retryAfterMs?: number
}

export type CursorProviderErrorOptions = CursorErrorDiagnostics & {
  origin: CursorErrorOrigin
  transient: boolean
  replaySafe: boolean
  retryable?: boolean
  hostRetryable?: boolean
  cause?: unknown
}

/** Structured provider failure with retry and transport diagnostics. */
export class CursorProviderError extends Error {
  readonly origin: CursorErrorOrigin
  readonly transient: boolean
  replaySafe: boolean
  /**
   * The Run failed because Cursor could not restore the resumed checkpoint
   * (it requested blobs this client does not hold) before producing anything.
   * Recovery must reseed a new conversation instead of resuming that checkpoint.
   */
  checkpointUnusable?: boolean
  readonly statusCode?: number
  readonly grpcStatus?: number | string
  readonly rstCode?: number
  readonly code?: string
  readonly cursorError?: number
  readonly retryAfterMs?: number
  /** Cursor's classified verdict, or false once provider retries must stop. */
  readonly retryable?: boolean
  /**
   * The provider stopped, but the host may send the turn again: the failed
   * attempt only showed text or reasoning, before any checkpoint. Cursor CLI
   * resends the same action in this case.
   */
  readonly hostRetryable?: boolean
  /** What the failed attempt did that a replay inside the Run would repeat. */
  replayBarrier?: "output-only" | "stateful"
  /**
   * The attempt's only barriers were Cursor's echoes of the Run's own injections and spill writes:
   * a replay inside the Run is still unsafe, but a history rebuild may represent them
   * (`canRebaseFromHistory`).
   */
  replayBarrierRebuildable?: boolean

  constructor(message: string, options: CursorProviderErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = "CursorProviderError"
    this.origin = options.origin
    this.transient = options.transient
    this.replaySafe = options.replaySafe
    this.statusCode = options.statusCode
    this.grpcStatus = options.grpcStatus
    this.rstCode = options.rstCode
    this.code = options.code
    this.cursorError = options.cursorError
    this.retryAfterMs = options.retryAfterMs
    this.retryable = options.retryable
    this.hostRetryable = options.hostRetryable
  }
}

/** Connect error code → HTTP status, per https://connectrpc.com/docs/protocol/#error-codes. */
const CONNECT_CODE_HTTP_STATUS: Readonly<Record<string, number>> = {
  canceled: 499,
  unknown: 500,
  invalid_argument: 400,
  deadline_exceeded: 504,
  not_found: 404,
  already_exists: 409,
  permission_denied: 403,
  resource_exhausted: 429,
  failed_precondition: 400,
  aborted: 409,
  out_of_range: 400,
  unimplemented: 501,
  internal: 500,
  unavailable: 503,
  data_loss: 500,
  unauthenticated: 401,
}

/** Status for a final failure whose Connect code maps to 5xx (internal, unknown, …). */
const NON_RETRYABLE_SERVER_STATUS = 400

/**
 * `ErrorDetails.Error` values that name a limit on the user's plan, usage or
 * request rate: Cursor CLI's upgrade and payment actions, and the other rate
 * limits Cursor names (OpenAI, GPT-4 Vision preview, API key).
 */
const CURSOR_LIMIT_ERRORS: ReadonlySet<number> = new Set([
  9, 7, 23, 67, 10, 8, 50, 51, 22,
  44, 45,
  14, 28, 34,
])
/** CUSTOM_MESSAGE and CUSTOM carry only Cursor's text, not a reason. */
const CURSOR_TEXT_ONLY_ERRORS: ReadonlySet<number> = new Set([29, 52])

/**
 * Cursor sends user limits, its provider errors and High Load all as
 * `resource_exhausted`, and hosts show a 429 as a usage or rate limit. It stays
 * for a named limit or an unnamed reason; any other reason Cursor names is a
 * final server error.
 */
function statusForConnectCode(error: CursorProviderError): number {
  if (error.code === undefined || !Object.hasOwn(CONNECT_CODE_HTTP_STATUS, error.code)) {
    return CONNECT_CODE_HTTP_STATUS.unknown!
  }
  const reason = error.cursorError
  if (
    error.code === "resource_exhausted" && reason !== undefined &&
    !CURSOR_LIMIT_ERRORS.has(reason) && !CURSOR_TEXT_ONLY_ERRORS.has(reason)
  ) return NON_RETRYABLE_SERVER_STATUS
  return CONNECT_CODE_HTTP_STATUS[error.code]!
}

/** OpenCode persists the HTTP response body. Use closed templates here:
 * auth loaders, remote ErrorDetails and retry causes can contain arbitrary
 * text. The retry-word sanitizer alone is not a privacy boundary. */
function terminalResponseMessage(error: CursorProviderError, status: number): string {
  const { message, code } = error
  if (error instanceof CursorAuthError) {
    if (/^(?:Grok Build|Cursor) rejected the API key(?: \(HTTP [45]\d\d\))?; create a new key and sign in with it$/.test(message)) return message
    if (code === "api_key_rejected") return "Grok Build rejected the API key. Create a new key and sign in with it."
    if (code === "sign_in_policy_violation") return "Grok Build sign-in policy blocks this login. Sign in with an allowed account."
    if (code === "no_credential") return "No Grok Build login found. Connect Grok Build first."
    if (code === "session_expired" || code === "session_logout") return "Grok Build login expired. Please sign in again."
    if (message === "Grok Build API key must start with crsr_ or grok_" ||
        message === "Grok Build provider: a raw API key was supplied as an access token; pass it as apiKey" ||
        message === "Grok Build provider: no access token or API key provided") return message
    return "Grok Build authentication failed. Please reauthenticate with Grok Build."
  }
  if (error instanceof CursorContentRefusalError) {
    return "Grok Build refused the request: The provider refused to serve this request based on the content"
  }
  if (code === "CURSOR_FRAME_SIZE_LIMIT" && /^Cursor Run frame exceeds the \d{1,12}-byte limit$/.test(message)) return message
  if (code === "CURSOR_INBOUND_LIMIT" || code === "CURSOR_HELD_QUEUE_LIMIT" || code === "CURSOR_FRAME_SIZE_LIMIT") {
    return "Grok Build exceeded the response buffer limit. Check completed tools before continuing."
  }
  if (code === "out_of_range" && /^Grok Build attachment rejected: (?:Inline video|The entire decoded request, including context,) exceeds the server limit of \d{1,12} bytes for this request\.$/.test(message)) return message
  if (status === 429) {
    return /your team has reached its usage limit/i.test(message)
      ? "Your team has reached its usage limit. Check the Grok Build team plan."
      : "Grok Build reported a usage or request limit. Check the current plan and usage."
  }
  if (status === 403) return "Grok Build denied this request. Check model access and permissions."
  if (code === "invalid_argument" && message.startsWith("Grok Build API error (code=invalid_argument): Request blocked by Anthropic ")) {
    return "Request blocked by Anthropic under its usage policy."
  }
  if (code === "invalid_argument" && message.startsWith("Cursor variant selection ")) return "The selected Grok Build model variant cannot be used. Pick a variant again."
  if (code === "invalid_argument") return "Grok Build rejected the request. Check the model, settings and attachments."
  if (code === "canceled" || code === "aborted") return "The Grok Build request was cancelled."
  return "Grok Build could not complete this request. Check the model and provider status."
}

/**
 * The error the host receives. Like Cursor CLI, a request Cursor declared not
 * retryable (see `cursorCliRetryable`), a spent/unsafe provider retry, or an
 * authentication failure ends the turn: it becomes an AI SDK `APICallError`
 * with `isRetryable: false` and the
 * conventional `x-should-retry: false` header, which OpenCode 2 checks first
 * (it retries a failure with no status or recognized code). OpenCode 1.x
 * ignores both and retries any status >= 500 or a message matching its retry
 * patterns, so the status is the Connect code's HTTP status capped below 500
 * (Cursor CLI decides from the verdict, never the code) and the message is
 * sanitized. The original code stays on `cause`.
 *
 * A `hostRetryable` failure is the opposite: Cursor CLI would send the same
 * action again, but output the host already shows stops the provider from
 * doing so. It becomes an `APICallError` with `isRetryable: true`, which
 * OpenCode 1.x retries as the same step, and `x-should-retry: true` without a
 * status, which OpenCode 2 continues after the shown output.
 */
export function hostFacingError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error))
  const auth = error instanceof CursorAuthError
  if (!auth && error instanceof CursorProviderError && error.hostRetryable) {
    return new APICallError({
      message: retryMessage(error) ?? `Grok Build 请求中断。${retryFailureCause(error)}。可自动重试。`,
      url: "cursor://agent.v1.AgentService/Run",
      requestBodyValues: {},
      responseHeaders: {
        "x-should-retry": "true",
        ...(error.retryAfterMs === undefined ? {} : { "retry-after-ms": String(error.retryAfterMs) }),
      },
      isRetryable: true,
      cause: error,
    })
  }
  if (!auth && (!(error instanceof CursorProviderError) || error.retryable !== false)) return error
  const refused = error instanceof CursorContentRefusalError
  const status = auth ? (error.statusCode === 403 ? 403 : 401) : refused ? 400 : statusForConnectCode(error)
  // OpenCode 2.6.6 packages/core/src/aisdk.ts failure() builds a Response
  // from responseBody before data. Keep the content-filter code in both.
  const retry = retryMessage(error)
  const message = retry ? escapeRetryPatterns(retry) : sanitizeHostTerminalMessage(terminalResponseMessage(error, status))
  return new APICallError({
    message: auth || refused || retry ? message : sanitizeHostTerminalMessage(error.message),
    url: "cursor://agent.v1.AgentService/Run",
    requestBodyValues: {},
    statusCode: status >= 500 ? NON_RETRYABLE_SERVER_STATUS : status,
    responseHeaders: { "x-should-retry": "false" },
    responseBody: JSON.stringify({ error: { message, ...(refused ? { code: "content_filter" } : {}) } }),
    // OpenCode 2 reports this code as `provider.content-filter`; 1.x shows the message.
    ...(refused ? { data: { error: { code: "content_filter" } } } : {}),
    isRetryable: false,
    cause: error,
  })
}

export class CursorLocalCancellationError extends CursorProviderError {
  constructor(message = "Grok Build request cancelled locally", cause?: unknown) {
    super(message, {
      origin: "local-cancel",
      transient: false,
      replaySafe: false,
      cause,
    })
    this.name = "CursorLocalCancellationError"
  }
}

export class CursorTransportError extends CursorProviderError {
  constructor(
    message: string,
    options: Omit<CursorProviderErrorOptions, "origin"> = {
      transient: true,
      replaySafe: true,
    },
  ) {
    super(message, { ...options, origin: "transport" })
    this.name = "CursorTransportError"
  }
}

export class CursorServerError extends CursorProviderError {
  constructor(message: string, options: Omit<CursorProviderErrorOptions, "origin">) {
    super(message, { ...options, origin: "server" })
    this.name = "CursorServerError"
  }
}

// No error code or detail tells this refusal from a rejected login: Cursor sends
// `unauthenticated`, ERROR_UNAUTHORIZED and a login action for both.
const CONTENT_REFUSAL_TEXT = /\brefused to serve this request based on (?:the|its) content\b/i

/** The model's provider refused the request for what it says. The credential works, and the same request is refused again. */
export class CursorContentRefusalError extends CursorServerError {
  constructor(explanation: string, code: string) {
    super(`Grok Build refused the request: ${explanation}`, { transient: false, retryable: false, replaySafe: true, code })
    this.name = "CursorContentRefusalError"
  }

  /** The refusal among Cursor's texts for a failure, most specific first. */
  static from(code: string, texts: readonly unknown[]): CursorContentRefusalError | undefined {
    const explanation = texts.find((text): text is string => typeof text === "string" && CONTENT_REFUSAL_TEXT.test(text))
    return explanation === undefined ? undefined : new CursorContentRefusalError(explanation, code)
  }
}

export class CursorProtocolError extends CursorProviderError {
  constructor(message: string, options: Partial<CursorErrorDiagnostics> & { cause?: unknown; retryable?: boolean } = {}) {
    super(message, {
      ...options,
      origin: "protocol",
      retryable: options.retryable === false ? false : undefined,
      transient: false,
      replaySafe: false,
    })
    this.name = "CursorProtocolError"
  }
}

export class CursorAuthError extends CursorProviderError {
  constructor(
    message = "Grok Build authentication failed; reauthenticate with Grok Build",
    options: Partial<CursorErrorDiagnostics> & { cause?: unknown; replaySafe?: boolean } = {},
  ) {
    super(message, {
      ...options,
      origin: "auth",
      transient: false,
      replaySafe: options.replaySafe ?? false,
    })
    this.name = "CursorAuthError"
  }
}

function isUnauthenticatedStatus(status: number | string | undefined): boolean {
  if (status === undefined) return false
  const normalized = String(status).toLowerCase().replaceAll("-", "_")
  return normalized === "16" || normalized === "unauthenticated"
}

/**
 * Cursor refused the request's credential (HTTP 401 / gRPC unauthenticated),
 * as opposed to refusing the account an action (403 / permission_denied).
 * Only this case is worth one renewed-token retry.
 */
export function isRejectedCredentialError(error: unknown): error is CursorAuthError {
  return error instanceof CursorAuthError && (
    error.statusCode === 401 ||
    isUnauthenticatedStatus(error.grpcStatus) ||
    isUnauthenticatedStatus(error.code)
  )
}

/**
 * OpenCode 1.x SessionRetry retries an error whose message matches these
 * patterns even when it is marked non-retryable (`RETRYABLE_MESSAGE_PATTERNS`
 * and the `exhausted` / `unavailable` / `too_many_requests` substrings in
 * upstream `packages/opencode/src/session/retry.ts`, v1.19). The status
 * patterns match anywhere, so "$1500" or "500k" also re-arm it.
 */
const HOST_RETRY_MESSAGE_PATTERNS: readonly RegExp[] = [
  /429|500|502|503|504|524/gi,
  /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests|too_many_requests/gi,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/gi,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/gi,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/gi,
  /try your request again|retry your request|resource exhausted|resource_exhausted/gi,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/gi,
  /exhausted|unavailable/gi,
]

/** Invisible U+2060 WORD JOINER: the text reads the same but no longer matches. */
const WORD_JOINER = "\u2060"

/**
 * When this provider has already spent its Run retry budget, decided a replay
 * would be unsafe, or Cursor declared the request not retryable, the
 * host-facing message must not re-arm OpenCode's SessionRetry loop. Common
 * trigger words get readable replacements; any remaining match (status-like
 * digits, Cursor's own wording) is split with a word joiner. Keep the real
 * gRPC/HTTP code on structured fields (`code`, `grpcStatus`).
 */
export function sanitizeHostTerminalMessage(message: string): string {
  const text = message
    .replace(/\bresource[_\s-]?exhausted\b/gi, "capacity_limit")
    .replace(/\bservice[_\s-]?unavailable\b/gi, "capacity_limit")
    .replace(/\bunavailable\b/gi, "capacity_limit")
    .replace(/\boverloaded\b/gi, "capacity_limit")
    .replace(/\bretry exhausted\b/gi, "retries finished")
    .replace(/\bexhausted\b/gi, "finished")
  return escapeRetryPatterns(text)
}

// Keep the spelling of known diagnostic codes in a localized retry message.
function escapeRetryPatterns(text: string): string {
  // A joiner can add a `\b` boundary, so repeat until nothing matches.
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    for (const pattern of HOST_RETRY_MESSAGE_PATTERNS) {
      text = text.replace(pattern, (match) => {
        changed = true
        return `${match[0]}${WORD_JOINER}${match.slice(1)}`
      })
    }
    if (!changed) break
  }
  // The host also scans the serialized body. An escape such as a carriage
  // return followed by "ate limit" must not become a retry trigger.
  const encoded = JSON.stringify(text)
  if (HOST_RETRY_MESSAGE_PATTERNS.some(pattern => encoded.search(pattern) !== -1)) {
    text = text.replace(/[\u0000-\u001f\ud800-\udfff](?=\w)/gu, "$&" + WORD_JOINER)
  }
  return text
}

export class CursorRetryExhaustedError extends CursorProviderError {
  readonly attempts: number

  constructor(attempts: number, last: CursorProviderError) {
    // Host-facing text must not contain OpenCode SessionRetry trigger words
    // ("unavailable", "exhausted", …). Structured fields keep the real code.
    super(
      `Grok Build Run failed after ${attempts} attempts: ${sanitizeHostTerminalMessage(last.message)}`,
      {
        origin: last.origin,
        transient: false,
        replaySafe: false,
        retryable: false,
        ...errorDiagnostics(last),
        cause: last,
      },
    )
    this.name = "CursorRetryExhaustedError"
    this.attempts = attempts
  }
}

const OFFLINE_NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTDOWN",
  "EHOSTUNREACH",
])

/** A local name-resolution/routing failure, including a fetch wrapper's cause. */
export function offlineNetworkCode(error: unknown): string | undefined {
  const seen = new Set<unknown>()
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error)
    const code = errorCode(error)
    if (code && OFFLINE_NETWORK_CODES.has(code)) return code
    error = (error as { cause?: unknown }).cause
  }
  return undefined
}

const TRANSIENT_NETWORK_CODES = new Set([
  ...OFFLINE_NETWORK_CODES,
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENETRESET",
  "EPIPE",
  "ERR_HTTP2_GOAWAY_SESSION",
  "ERR_HTTP2_SESSION_ERROR",
  "ERR_HTTP2_STREAM_CANCEL",
  "ERR_HTTP2_STREAM_ERROR",
  "ETIMEDOUT",
])

export function isTransientGrpcStatus(status: number | string): boolean {
  const normalized = String(status).toLowerCase().replaceAll("-", "_")
  return (
    normalized === "8" ||
    normalized === "13" ||
    normalized === "14" ||
    normalized === "internal" ||
    normalized === "resource_exhausted" ||
    normalized === "unavailable"
  )
}

export function isAuthGrpcStatus(status: number | string): boolean {
  const normalized = String(status).toLowerCase().replaceAll("-", "_")
  return (
    normalized === "7" ||
    normalized === "16" ||
    normalized === "permission_denied" ||
    normalized === "unauthenticated"
  )
}

export function cursorHttpError(
  operation: string,
  statusCode: number,
  diagnostics: Omit<CursorErrorDiagnostics, "statusCode"> & { cause?: unknown } = {},
): CursorProviderError {
  if (statusCode === 401 || statusCode === 403) {
    // A rejected credential means the server did no work: replaying with a
    // renewed token is safe unless the attempt already crossed a barrier.
    return new CursorAuthError(
      `Grok Build authentication failed (HTTP ${statusCode}); reauthenticate with Grok Build`,
      { ...diagnostics, statusCode, replaySafe: statusCode === 401 },
    )
  }
  return new CursorServerError(`${operation} HTTP ${statusCode}`, {
    ...diagnostics,
    statusCode,
    transient: statusCode === 429 || statusCode >= 500,
    replaySafe: true,
  })
}

export function cursorGrpcError(
  operation: string,
  grpcStatus: number | string,
  diagnostics: Omit<CursorErrorDiagnostics, "grpcStatus"> = {},
): CursorProviderError {
  if (isAuthGrpcStatus(grpcStatus)) {
    return new CursorAuthError(
      `Grok Build authentication failed (gRPC ${grpcStatus}); reauthenticate with Grok Build`,
      { ...diagnostics, grpcStatus, replaySafe: isUnauthenticatedStatus(grpcStatus) },
    )
  }
  return new CursorServerError(`${operation} gRPC status ${grpcStatus}`, {
    ...diagnostics,
    grpcStatus,
    transient: isTransientGrpcStatus(grpcStatus),
    replaySafe: true,
  })
}

export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

export function toCursorProviderError(
  error: unknown,
  options: { replaySafe: boolean; fallback?: string } = { replaySafe: false },
): CursorProviderError {
  if (error instanceof CursorProviderError) {
    error.replaySafe = options.replaySafe && error.replaySafe
    return error
  }

  const code = errorCode(error) ?? offlineNetworkCode(error)
  const name = error instanceof Error ? error.name : "Error"
  const message = error instanceof Error ? error.message : ""
  if (name.startsWith("Auth") || /access token|api key|authentication/i.test(message)) {
    return new CursorAuthError(undefined, { code, cause: error })
  }

  const httpStatus = /\bHTTP\s+(\d{3})\b/i.exec(message)?.[1]
  if (httpStatus) {
    const failure = cursorHttpError("Grok Build request failed with", Number(httpStatus), { code, cause: error })
    failure.replaySafe = options.replaySafe && failure.replaySafe
    return failure
  }

  if (code && TRANSIENT_NETWORK_CODES.has(code)) {
    return new CursorTransportError(`Grok Build transport failure (${code})`, {
      transient: true,
      replaySafe: options.replaySafe,
      code,
      cause: error,
    })
  }
  if (error instanceof TypeError) {
    return new CursorProtocolError(options.fallback ?? "Invalid Grok Build provider configuration", {
      code,
      cause: error,
    })
  }
  return new CursorProtocolError(options.fallback ?? `Grok Build provider failure (${name})`, {
    code,
    cause: error,
  })
}

function errorDiagnostics(cause: CursorProviderError): CursorErrorDiagnostics {
  const { statusCode, grpcStatus, rstCode, code, cursorError, retryAfterMs } = cause
  return { statusCode, grpcStatus, rstCode, code, cursorError, retryAfterMs }
}

const retryCauses: Readonly<Record<string, string>> = {
  CURSOR_AGENT_URL_TIMEOUT: "获取服务地址超时",
  CURSOR_AVAILABLE_MODELS_TIMEOUT: "获取模型列表超时",
  CURSOR_MODEL_READINESS_TIMEOUT: "等待模型就绪超时",
  CURSOR_RUN_REPLY_FAILED: "向服务端发送结果失败",
  CURSOR_SEMANTIC_IDLE_TIMEOUT: "等待模型回复超时",
  CURSOR_READ_IDLE_TIMEOUT: "读取响应超时",
  CURSOR_STREAM_CLOSED_EARLY: "回复还没结束，连接就已关闭",
  CURSOR_WRITE_BACKPRESSURE: "发送数据时连接阻塞",
  CURSOR_PROXY_CONNECT_FAILED: "无法连接代理",
  CURSOR_PROXY_CONNECT_REJECTED: "代理拒绝连接",
  CURSOR_PROXY_TLS_FAILED: "代理安全连接失败",
  CURSOR_PROXY_ABORTED: "代理连接中断",
  ECONNRESET: "连接被重置",
  ECONNREFUSED: "连接被拒绝",
  ENETUNREACH: "网络不可达",
  EHOSTUNREACH: "无法连接目标主机",
  EPIPE: "连接已关闭，发送失败",
  ETIMEDOUT: "网络连接超时",
  ENOTFOUND: "域名解析失败",
  EAI_AGAIN: "域名解析暂时失败",
  ERR_HTTP2_STREAM_CANCEL: "响应流被取消",
  ERR_HTTP2_STREAM_ERROR: "响应流异常中断",
  ERR_HTTP2_GOAWAY_SESSION: "服务端已停止接收新请求",
  ERR_HTTP2_SESSION_ERROR: "HTTP/2 连接异常中断",
  NGHTTP2_INTERNAL_ERROR: "HTTP/2 连接内部错误",
  internal: "服务端内部错误",
  unavailable: "服务暂时不可用",
  capacity_limit: "服务暂时繁忙或容量受限",
  deadline_exceeded: "服务端处理超时",
  resource_exhausted: "服务端资源或请求额度受限",
  permission_denied: "服务端拒绝访问",
  unauthenticated: "身份验证失败",
}

/** Only known codes and bounded numeric fields may enter a saved session.
 * The transport sometimes wraps the socket error without copying its code. */
export function retryFailureCause(error: CursorProviderError): string {
  let { statusCode, grpcStatus, rstCode, cursorError } = error
  const info: string[] = []
  let reason: string | undefined
  let waitMs: number | undefined
  let source: unknown = error
  for (let depth = 0; depth < 8 && source && typeof source === "object"; depth++) {
    const code = errorCode(source)
    if (source instanceof CursorProviderError) {
      statusCode ??= source.statusCode
      grpcStatus ??= source.grpcStatus
      rstCode ??= source.rstCode
      cursorError ??= source.cursorError
    }
    if (source instanceof CursorTransportError) {
      if (source.message === "GetServerConfig network request failed") {
        reason ??= "获取服务地址时网络请求失败"
        info.push("GetServerConfig")
      } else if (source.message === "AvailableModels network request failed") {
        reason ??= "获取模型列表时网络请求失败"
        info.push("AvailableModels")
      }
      const offline = /^Grok Build stayed unreachable for (\d{1,6}) minutes?$/.exec(source.message)
      if (offline) info.push(`已离线 ${offline[1]} 分钟`)
      // These local transport timers predate structured durations. Never echo the origin.
      const duration = /^(?:Cursor Run sent no frames for |Cursor Run stream read-idle timeout after |(?:HTTP\/2 connect to \S+|GetServerConfig|AvailableModels) timed out after |Cursor HTTP\/2 cached session ping timed out after )(\d{1,10})ms(?: — connection presumed dead)?$/.exec(source.message)
      if (duration) {
        waitMs = Number(duration[1])
        reason ??= "网络连接超时"
      }
    }
    if (code && !info.includes(code) && (Object.hasOwn(retryCauses, code) || Object.hasOwn(CONNECT_CODE_HTTP_STATUS, code) || TRANSIENT_NETWORK_CODES.has(code))) {
      info.push(code)
      reason = retryCauses[code] ?? reason ?? (TRANSIENT_NETWORK_CODES.has(code) ? "网络连接中断" : "服务端返回错误")
    }
    source = (source as { cause?: unknown }).cause
  }
  if (typeof statusCode === "number" && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) {
    info.push(`HTTP ${statusCode}`)
    reason ??= statusCode === 429 ? "请求频率或用量受限" : statusCode >= 500 ? "服务端请求失败" : "服务端拒绝请求"
  }
  if (typeof grpcStatus === "number" || typeof grpcStatus === "string") {
    const grpc = String(grpcStatus).toLowerCase().replaceAll("-", "_")
    if (/^(?:[1-9]|1[0-6])$/.test(grpc) || Object.hasOwn(CONNECT_CODE_HTTP_STATUS, grpc)) {
      if (!info.includes(grpc)) info.push(`gRPC ${grpc}`)
      const name = grpc === "4" ? "deadline_exceeded" : grpc === "8" ? "resource_exhausted"
        : grpc === "13" ? "internal" : grpc === "14" ? "unavailable" : grpc
      reason ??= retryCauses[name]
    }
  }
  if (typeof rstCode === "number" && Number.isInteger(rstCode) && rstCode > 0 && rstCode <= 13) {
    info.push(`HTTP/2 RST ${rstCode}`)
    reason ??= rstCode === 8 ? "响应流被取消" : "响应流被重置"
  }
  if (typeof cursorError === "number" && Number.isInteger(cursorError) && cursorError > 0 && cursorError <= 65535) {
    info.push(`Grok Build ${cursorError}`)
    if (CURSOR_LIMIT_ERRORS.has(cursorError)) reason = "请求频率或用量受限"
    else if (cursorError === 41) reason = "服务端负载过高"
    else if (cursorError === 57) reason = "上游模型服务出错"
  }
  reason ??= error.origin === "transport" ? "连接中断" : error.origin === "server" ? "服务端返回错误" : "请求中断"
  if (waitMs && waitMs <= 2_147_483_647) info.push(waitMs < 1_000 ? `${waitMs} 毫秒` : `${waitMs / 1000} 秒`)
  return info.length ? `${reason}（${info.join("，")}）` : `${reason}，没有可识别的错误码`
}

const barrierExplanation: Record<ReplayBarrierReason, string> = {
  "visible-text": "已有部分回复",
  "visible-reasoning": "已有部分思考内容",
  "visible-tool-row": "已显示工具调用记录",
  "display-tool-lifecycle": "无法确认工具是否已执行",
  "non-control-exec": "无法确认工具是否已执行",
  "stateful-interaction": "无法确认新消息或操作结果是否已保存",
  "unknown-or-malformed-frame": "本轮有服务消息无法核实，不能确定哪些操作已完成",
  "undecodable-frame": "本轮有部分响应无法解码，不能确定哪些操作已完成",
  "unmatched-tool-abort": "本轮有一条工具取消通知无法与调用记录对应",
  "frame-event-overflow": "响应记录过多，无法确认最后的进度",
}

type RetryOutcome =
  | { kind: "host"; beforeOutput: boolean }
  | { kind: "stalled"; resumes: number }
  | { kind: "unsafe"; attempt: number; stage: string; barrier?: ReplayBarrierReason }

class CursorRetryError extends CursorProviderError {
  constructor(message: string, cause: CursorProviderError, readonly outcome: RetryOutcome) {
    super(message, {
      origin: cause.origin, transient: false, replaySafe: false, ...errorDiagnostics(cause), cause,
      ...(outcome.kind === "host" ? { hostRetryable: true } : { retryable: false }),
    })
  }
}

function retryMessage(error: CursorProviderError): string | undefined {
  if (error instanceof CursorRetryExhaustedError) {
    return `Grok Build 已尝试 ${error.attempts} 次，仍未完成请求。${retryFailureCause(error)}。请稍后再试。`
  }
  if (!(error instanceof CursorRetryError)) return
  const result = error.outcome
  if (result.kind === "host") {
    const stage = result.beforeOutput ? "未能发起请求" : "在保存进度前中断了回复"
    return `Grok Build ${stage}。${retryFailureCause(error)}。可自动重试。`
  }
  if (result.kind === "stalled") {
    return `Grok Build 已尝试恢复 ${result.resumes} 次，仍未保存新进度。${retryFailureCause(error)}。请核对已完成的操作，再继续未完成的部分。`
  }
  const barrier = result.barrier
  const detail = barrier && Object.hasOwn(barrierExplanation, barrier) ? `${barrierExplanation[barrier]}。` : ""
  const check = !barrier || barrier === "non-control-exec" || barrier === "unknown-or-malformed-frame"
    || barrier === "undecodable-frame" || barrier.includes("tool") ? "工具记录" : "最后的进度"
  return `Grok Build 在${result.stage}时中断（第 ${result.attempt} 次尝试）。${retryFailureCause(error)}。${detail}为避免重复执行，已停止自动重试。请核对${check}，再继续未完成的部分。`
}

/**
 * A transient failure after the attempt showed only text or reasoning, before
 * any checkpoint of the turn. Cursor CLI sends the same action again; the host
 * does that here (see `hostFacingError`), and the lost-request record carries
 * the user's request once.
 */
export function hostRetryError(cause: CursorProviderError, beforeOutput = false): CursorProviderError {
  return new CursorRetryError(
    beforeOutput
      ? `${cause.message}; the Run could not start and the turn can be sent again`
      : `${cause.message} after visible output, before Grok Build saved a checkpoint; the turn can be sent again`,
    cause, { kind: "host", beforeOutput },
  )
}

/**
 * Cursor CLI stops automatic resumes after two resumed attempts that streamed
 * but saved no checkpoint, so the turn does not repeat the same work forever.
 */
export function noProgressResumeError(cause: CursorProviderError, resumes: number): CursorProviderError {
  return new CursorRetryError(
    `Grok Build Run stopped after ${resumes} resume attempts made no progress; ` +
      "send a message to continue from the last saved state",
    cause, { kind: "stalled", resumes },
  )
}

export function retrySuppressedError(
  cause: CursorProviderError,
  reason: string,
  attempt: number,
  maxAttempts: number,
  barrier?: ReplayBarrierReason,
): CursorProviderError {
  const subject = sanitizeHostTerminalMessage(
    cause.message.replace(/^Cursor Run stream /, "Cursor stream "),
  )
  const stage = reason === "while opening the Run" ? "发送请求"
    : reason === "while opening the replacement Run" ? "重新连接"
    : reason === "while delivering a background shell result" ? "处理后台命令结果"
    : "接收回复"
  return new CursorRetryError(
    `${subject} ${reason}; automatic retry unsafe (attempt ${attempt}/${maxAttempts})`,
    cause, { kind: "unsafe", attempt, stage, barrier },
  )
}
