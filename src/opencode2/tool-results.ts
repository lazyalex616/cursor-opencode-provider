import { isLegacyEditPlaceholder } from "../early-tool-rows.js"
import { asRecord as record } from "../values.js"
import { sessionManager, type CursorSession } from "../session.js"
import type { SessionDomain } from "./types.js"

/** OpenCode 2 publishes a background id in the structured tool result.
 * Its model-facing content is prose and omits the structured metadata. Capture
 * the id before lowering, only for the host call owned by this parent Run. */
export function captureChildLaunch(parent: string, callID: string, value: unknown): boolean {
  const result = record(value)
  const metadata = record(result?.metadata)
  const output = record(result?.output)
  const id = metadata?.sessionID ?? output?.sessionID
  if (!parent || typeof id !== "string" || id === parent || !/^ses_[A-Za-z0-9_-]{1,220}$/.test(id)) return false
  if ((metadata?.status ?? output?.status) !== "running") return false
  for (const source of [metadata, output]) {
    if (source?.status != null && source.status !== "running") return false
    if (source?.sessionID != null && source.sessionID !== id) return false
  }
  const session = sessionManager.findOpenByOpenCodeSessionId(parent)
  if (!session || session.openCodeSessionId !== parent || session.hostInterrupted) return false
  for (const [exec, pending] of session.pending) {
    if (pending.state !== "pending" || pending.bridged || pending.toolName !== "subagent"
      || (pending.resultField !== "subagent_result" && pending.resultField !== "mcp_result")
      || (pending.hostCallId ?? `cursor_${session.sessionId}_${exec}`) !== callID) continue
    // A duplicate completion cannot redirect a pending call to a different child.
    if (pending.resultMetadata?.hostChildID !== undefined) return pending.resultMetadata.hostChildID === id
    pending.resultMetadata = { ...pending.resultMetadata, hostChildID: id }
    return true
  }
  return false
}

/** Only after a native background Task returned its id to this Run. Verify the
 * parent again before releasing a result. Never forward reasoning, shell output,
 * errors or the child's transcript. */
export function childTaskReader(host: Pick<SessionDomain, "get" | "context">): NonNullable<CursorSession["readChildTask"]> {
  const millis = (value: unknown) => {
    const n = typeof value === "number" ? value : record(value)?.epochMillis
    return typeof n === "number" && Number.isFinite(n) ? n : undefined
  }
  return async (parent, child, startedAt) => {
    const request = { sessionID: child }
    const info = await host.get(request)
    if (info.id !== child || info.parentID !== parent || parent === child) return { state: "missing" }
    const busy = millis(info.time?.busy)
    const idle = millis(info.time?.idle)
    // A follow-up is queued before the child starts. During that gap OpenCode
    // can still report the previous turn's idle time and successful outcome.
    if (idle === undefined || (busy !== undefined && busy >= idle) || (startedAt !== undefined && idle < startedAt)) {
      return { state: "running" }
    }
    if (!host.context || info.outcome !== "succeeded") return { state: "failed" }
    const history = await host.context(request)
    let calls = 0
    let text = ""
    let latestPrompt: number | undefined
    let awaitingAssistant = false
    for (const entry of history) {
      const message = record(entry)
      if (message?.type === "user") {
        text = ""
        calls = 0
        latestPrompt = millis(record(message.time)?.created)
        awaitingAssistant = true
      }
      if (message?.type !== "assistant") continue
      awaitingAssistant = false
      // A malformed final assistant record cannot confirm an earlier answer.
      if (!Array.isArray(message.content)) {
        text = ""
        continue
      }
      const parts = message.content.map(record)
      calls += parts.filter(item => item?.type === "tool").length
      text = message.finish === "stop" ? parts.flatMap(part =>
        part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("") : ""
    }
    const latest = await host.get(request)
    if (latest.id !== child || latest.parentID !== parent) return { state: "missing" }
    if (millis(latest.time?.busy) !== busy || millis(latest.time?.idle) !== idle) return { state: "running" }
    if (awaitingAssistant || (startedAt !== undefined && (latestPrompt === undefined || latestPrompt < startedAt))) return { state: "running" }
    if (latest.outcome !== "succeeded" || !text.trim() || Buffer.byteLength(text) > 256 * 1024) return { state: "failed" }
    return { state: "complete", text, calls }
  }
}

/**
 * Preserve native result status before OpenCode's AI SDK lowers errors to text.
 * Upstream: https://github.com/anomalyco/opencode/blob/v2.0.27/packages/core/src/aisdk.ts#L652-L685
 * Native part.providerMetadata becomes SDK part.providerOptions (same file, L717-L720).
 */
export type ToolRefusal = "permission_denied" | "rejected"
export type NativeToolFailure = { type: string; text: string; refusal?: ToolRefusal }
export const TOOL_RESULT_STATUS_KEY = "opencodeToolResult"

export function nativeToolFailure(value: unknown, refusal?: ToolRefusal): NativeToolFailure {
  const envelope = record(value)
  const error = record(envelope?.error)
  const type = typeof error?.type === "string" && error.type ? error.type : "tool.execution"
  const message = typeof error?.message === "string" && error.message
    ? error.message : typeof value === "string" && value ? value : `OpenCode tool failed (${type})`
  const content = Array.isArray(envelope?.content) ? envelope.content.flatMap(item => {
    const part = record(item)
    return part?.type === "text" && typeof part.text === "string" && part.text ? [part.text] : []
  }).join("\n") : ""
  return { type, text: content ? `${message}\n\n${content}` : message,
    ...(refusal ? { refusal } : type === "permission.rejected" ? { refusal: "rejected" as const } : {}) }
}

const STOPPED_SHELL =
  /(?:^|\n)Command interrupted by the user (?:before it started|\(shell ID: [^)\n]+\)(?:; it is still being stopped)?)\.$/

/**
 * OpenCode 2 reports a shell call the user stopped as an ordinary
 * `tool.execution` failure. Its message ends with this line; the `interrupted`
 * metadata beside it does not reach the prompt (v2.6.7
 * packages/core/src/shell/result.ts, tool/plugin/shell.ts).
 */
export function isStoppedShellFailure(toolName: string, error: string | undefined): boolean {
  return toolName === "shell" && error !== undefined && STOPPED_SHELL.test(error)
}

/** The native tool hook preserves the underlying typed permission cause. */
export function nativeToolRefusal(error: unknown): ToolRefusal | undefined {
  const seen = new Set<unknown>()
  for (let depth = 0; depth < 16 && !seen.has(error); depth++) {
    seen.add(error)
    const cause = record(error)
    if (!cause) return undefined
    if (cause._tag === "Permission.BlockedError") return "permission_denied"
    if (cause._tag === "Permission.CorrectedError" || cause._tag === "Permission.DeclinedError") return "rejected"
    error = cause.error
  }
  return undefined
}

/** OpenCode 2 replays a hosted call and its result together in the assistant
 * message. An old Cursor display row is not a server tool of the next provider.
 * Replace only complete pairs in a request copy. Move notices before local
 * calls so strict providers always see the calls followed by their results. */
export function projectLegacyEditNotices(messages: unknown[]): unknown[] {
  let projected: unknown[] | undefined
  for (let m = 0; m < messages.length; m++) {
    const message = record(messages[m])
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue
    const parts = message.content
    let content: unknown[] | undefined
    let firstCall: number | undefined
    for (let i = 0; i < parts.length; i++) {
      const call = record(parts[i])
      if (call?.type === "tool-call" && call.providerExecuted !== true) firstCall ??= content?.length ?? i
      content?.push(parts[i])
      if (call?.type !== "tool-call" || call.providerExecuted !== true || call.executed === false
        || !isLegacyEditPlaceholder(call.id, call.name, call.input)) continue
      const reply = record(parts[i + 1])
      if (reply?.type !== "tool-result" || reply.providerExecuted !== true || reply.executed === false
        || reply.id !== call.id || reply.name !== call.name) continue
      const result = record(reply.result)
      if (!result) continue
      const detail = result.type === "error" ? nativeToolFailure(result.value).text
        : result.type === "text" ? result.value : undefined
      if (typeof detail !== "string") continue
      content ??= parts.slice(0, i + 1)
      content.pop()
      const row = { type: "text", text: `\n[Cursor ${call.name} notice] ${detail}\n` }
      if (firstCall === undefined) content.push(row)
      else content.splice(firstCall++, 0, row)
      i++
    }
    if (content) {
      projected ??= messages.slice()
      projected[m] = { ...message, content }
    }
  }
  return projected ?? messages
}

/** Metadata travels with each part, including history and independently loaded SDK copies. */
export function preserveNativeToolResults(
  messages: readonly unknown[] | undefined, refusals: ReadonlyMap<string, ToolRefusal> = new Map(),
): any[] {
  if (!Array.isArray(messages)) return []
  return messages.map(message => {
    const msg = record(message)
    if ((msg?.role !== "tool" && msg?.role !== "assistant") || !Array.isArray(msg.content)) return message
    // Only failures need a status override inside hosted messages. Keep
    // successful hosted pairs and unrelated assistant messages untouched.
    if (msg.role === "assistant" && !msg.content.some(item => record(record(item)?.result)?.type === "error")) return message
    return { ...msg, content: msg.content.map(item => {
      const part = record(item)
      const result = record(part?.result)
      if (msg.role === "assistant" && result?.type !== "error") return item
      if (part?.type !== "tool-result" || typeof part.id !== "string" || !result
        || typeof result.type !== "string" || !["error", "text", "json", "content"].includes(result.type)) return item
      const metadata = record(part.providerMetadata)
      const cursor = record(metadata?.cursor)
      const status = result.type === "error"
        ? { callID: part.id, status: "error", failure: nativeToolFailure(result.value, refusals.get(part.id)) }
        : { callID: part.id, status: "completed" }
      return { ...part, providerMetadata: { ...metadata, cursor: { ...cursor, [TOOL_RESULT_STATUS_KEY]: status } } }
    }) }
  })
}

export function toolResultFailure(options: unknown, callID: string): NativeToolFailure | undefined {
  const status = record(record(record(options)?.cursor)?.[TOOL_RESULT_STATUS_KEY])
  if (status?.callID !== callID || status.status !== "error") return undefined
  const failure = record(status.failure)
  if (!failure || typeof failure.type !== "string" || typeof failure.text !== "string") return undefined
  const refusal = failure.refusal === "permission_denied" || failure.refusal === "rejected" ? failure.refusal : undefined
  return { type: failure.type, text: failure.text || `OpenCode tool failed (${failure.type || "tool.execution"})`,
    ...(refusal ? { refusal } : {}) }
}
