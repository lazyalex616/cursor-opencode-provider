import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { toolResultFailure } from "../opencode2/tool-results.js"
import { withdrawalStatus } from "./turn-provenance.js"
import type { SeedHistoryMessage } from "./request.js"

type Prompt = LanguageModelV3CallOptions["prompt"]
type Part = Record<string, unknown>
export type HistoryOptions = {
  sessionKey?: string
  preserveTrailingUser?: boolean
  toolResults?: "omit" | "all" | "trailing"
  liveTurnStart?: number
  missingTurnRequest?: { index: number; text: string }
  seeds?: Map<number, SeedHistoryMessage>
}

/** The SDK can put a provider-executed result beside its call. Only a
 * preceding call in this assistant message can own it. Never execute it. */
export function hostedResults(content: readonly unknown[]): Set<unknown> {
  const calls = new Map<string, string>()
  const results = new Set<unknown>()
  for (const raw of content) {
    const part = raw as Part | null
    const id = part?.toolCallId
    if (!part || typeof id !== "string" || !id || typeof part.toolName !== "string") continue
    if (part.type === "tool-call" && part.providerExecuted === true) calls.set(id, part.toolName)
    if (part.type === "tool-result" && calls.get(id) === part.toolName) {
      calls.delete(id)
      results.add(part)
    }
  }
  return results
}

export function extractAssistantHistoryText(msg: Part): string {
  if (typeof msg.content === "string") return msg.content
  if (!Array.isArray(msg.content)) return ""
  return msg.content.flatMap(p => p?.type === "text" && typeof p.text === "string" && p.text ? [p.text] : []).join("\n")
}

/** Assistant text and host observations have distinct authors. Preserve wire
 * order, and exclude live input by prompt index, never by the last seed role. */
export function projectHistory(prompt: Prompt, options: HistoryOptions, readers: {
  isNote: (message: Prompt[number]) => unknown
  user: (message: Part) => string
  output: (output: unknown, name: string) => { text: string; isError: boolean }
}): SeedHistoryMessage[] {
  const out: SeedHistoryMessage[] = []
  const policy = options.toolResults ?? "omit"
  let trailing = prompt.length
  if (policy === "trailing") {
    while (trailing && readers.isNote(prompt[trailing - 1]!)) trailing--
    while (trailing && prompt[trailing - 1]?.role === "tool") trailing--
  }
  const end = options.preserveTrailingUser ? prompt.length : options.liveTurnStart
    ?? (prompt.at(-1)?.role === "user" ? prompt.length - 1 : prompt.length)
  const seen = new Set<string>()
  for (let index = 0; index < end; index++) {
    if (options.missingTurnRequest?.index === index) {
      out.push({ role: "user", content: options.missingTurnRequest.text })
      seen.clear()
    }
    const message = prompt[index]!
    const add = (role: SeedHistoryMessage["role"], content: string, merge = true) => {
      const last = out.at(-1)
      const seed = merge && last?.role === role ? last : undefined
      if (seed) seed.content += `\n\n${content}`
      else out.push({ role, content })
      // Trimming keeps a suffix. The earliest fragment proves the entire
      // message survived, including results interleaved with assistant text.
      if (!options.seeds?.has(index)) options.seeds?.set(index, out.at(-1)!)
    }
    if (message.role === "user") {
      if (!readers.isNote(message)) seen.clear()
      const text = readers.user(message)
      if (text && text !== ".") add("user", text, false)
      continue
    }
    if (message.role !== "assistant" && message.role !== "tool") continue
    const include = policy === "all" || (policy === "trailing" && index >= trailing)
    if (message.role === "assistant" && (!include || !Array.isArray(message.content))) {
      const text = extractAssistantHistoryText(message)
      if (text) add("assistant", text)
      continue
    }
    if (!include) continue
    const hosted = message.role === "assistant" ? hostedResults(message.content) : undefined
    const prose: string[] = []
    const flush = () => { if (prose.length) add("assistant", prose.splice(0).join("\n")) }
    for (const part of message.content) {
      if (hosted && part.type === "text" && part.text) prose.push(part.text)
      if (part.type !== "tool-result" || (hosted && !hosted.has(part))) continue
      const { toolName: tool, toolCallId: callId } = part
      const key = JSON.stringify([tool, callId])
      if (callId && seen.has(key)) continue
      if (callId) seen.add(key)
      flush()
      const withdrawn = withdrawalStatus(options.sessionKey, callId)
      if (withdrawn) {
        const metadata = JSON.stringify({ source: "opencode-tool", tool, callId, status: withdrawn })
        add("user", `OpenCode host observation ${metadata}:\nOutcome unknown. Do not repeat this operation.`)
        continue
      }
      const failure = toolResultFailure(part.providerOptions, callId)
      const result = failure ? { text: failure.text, isError: true } : readers.output(part.output, tool)
      const metadata = JSON.stringify({ source: "opencode-tool", tool: tool || "tool", callId: callId || "",
        status: result.isError ? "error" : "completed" })
      add("user", `OpenCode host observation ${metadata}:\n${result.text}`)
    }
    flush()
  }
  if (options.missingTurnRequest?.index === end) out.push({ role: "user", content: options.missingTurnRequest.text })
  return out
}
