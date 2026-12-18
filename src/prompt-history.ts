import { createHash } from "node:crypto"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import type { SeedHistoryMessage } from "./protocol/request.js"
import { projectHistory, type HistoryOptions } from "./protocol/history-projection.js"
import { isBackgroundCompletionNote, isBackgroundResultHostNote } from "./protocol/host-notes.js"

/** Host-note shapes after classic `[User]:` unwrap (compaction transcript only). */
export function isCompactionHostNoteText(text: string): boolean {
  const trimmed = text.trim()
  return wrappedHostNote(trimmed, SYSTEM_UPDATE_OPEN, SYSTEM_UPDATE_CLOSE)
    || OPENCODE_INSTRUCTIONS.test(trimmed)
    || isBackgroundResultHostNote(trimmed)
    || isBackgroundCompletionNote(trimmed)
}

// OpenCode appends host notes after tool results: system updates, plan-agent
// reminders, and detached tool media with a synthetic caption.
const SYSTEM_UPDATE_OPEN = "<system-update>"
const SYSTEM_UPDATE_CLOSE = "</system-update>"
const SYSTEM_REMINDER_OPEN = "<system-reminder>"
const SYSTEM_REMINDER_CLOSE = "</system-reminder>"
const TOOL_MEDIA_CAPTION = "Attached media from tool result:"
// OpenCode 2 loads a nested AGENTS.md during a step as a synthetic user message
// of `Instructions from: <absolute path>\n<content>` blocks (the same text
// OpenCode 1 puts in a read's <system-reminder>). No marker reaches the provider.
const OPENCODE_INSTRUCTIONS = /^Instructions from: (?:\/|[A-Za-z]:[\\/])/
type HostTailNote = { notes?: string[]; media?: unknown[] }

function wrappedHostNote(text: string, open: string, close: string): boolean {
  return text.startsWith(open) && text.endsWith(close)
}

export function hostTailNote(message: LanguageModelV3CallOptions["prompt"][number]): HostTailNote | undefined {
  if (message.role === "system") return { notes: [message.content] }
  if (message.role !== "user" || !Array.isArray(message.content) || message.content.length === 0) return undefined
  const [first, ...media] = message.content
  if (first?.type === "text" && first.text === TOOL_MEDIA_CAPTION) return { media }
  const texts: string[] = []
  let append = false
  let reminderOnly = false
  for (const part of message.content) {
    if (part.type !== "text") return undefined
    const text = part.text.trim()
    if (
      wrappedHostNote(text, SYSTEM_UPDATE_OPEN, SYSTEM_UPDATE_CLOSE)
      || OPENCODE_INSTRUCTIONS.test(text)
      || isBackgroundResultHostNote(text)
    ) {
      texts.push(text)
      append = true
      continue
    }
    if (wrappedHostNote(text, SYSTEM_REMINDER_OPEN, SYSTEM_REMINDER_CLOSE)) {
      reminderOnly = true
      continue
    }
    return undefined
  }
  // Plan-mode reminders must not ride onto the tool result: they would tell
  // Cursor to keep planning after the user already approved execution.
  if (!append) return reminderOnly ? {} : undefined
  return { notes: texts }
}

/**
 * Host notes between the previous reply and the closing user message, e.g. an
 * OpenCode 2 `<system-update>` after MCP servers reconnect. The host's leading
 * system prompt is never one of them. Empty unless the prompt ends with a
 * user message that is not itself a note.
 */
export function hostNotesBeforeUserTurn(prompt: LanguageModelV3CallOptions["prompt"]): string[] {
  const last = prompt.length - 1
  if (last < 0 || prompt[last]!.role !== "user" || hostTailNote(prompt[last]!)) return []
  const firstNonSystem = prompt.findIndex((message) => message.role !== "system")
  const notes: string[] = []
  for (let index = last - 1; index > firstNonSystem; index--) {
    const note = hostTailNote(prompt[index]!)
    if (!note) break
    if (note.notes) notes.unshift(...note.notes)
  }
  return notes
}

/**
 * Split off host notes that trail the live tool results. They are not a new
 * user turn: the held Run must still receive its tool results.
 */
export function liveTail(prompt: LanguageModelV3CallOptions["prompt"]): { end: number; notes: string[]; media: unknown[] } {
  let end = prompt.length
  const notes: string[] = []
  const media: unknown[] = []
  while (end > 0) {
    const note = hostTailNote(prompt[end - 1])
    if (!note) break
    if (note.notes) notes.unshift(...note.notes)
    if (note.media) media.unshift(...note.media)
    end--
  }
  return { end, notes, media }
}

export function toolResultOutputToText(output: unknown, toolName?: unknown): { text: string; isError: boolean } {
  if (output == null) return { text: "", isError: false }
  if (typeof output === "string") return { text: output, isError: false }
  const o = output as Record<string, unknown>
  // LanguageModelV3 tool-result output: { type: "text"|"json"|"error-text"|..., value }
  const isError = o.type === "execution-denied" || (typeof o.type === "string" && o.type.startsWith("error"))
  if (o.type === "execution-denied") {
    return { text: String(o.reason || "Tool execution denied"), isError: true }
  }
  if (o.type === "text" || o.type === "error-text") {
    return { text: String(o.value ?? "") || (isError ? "OpenCode tool execution failed" : ""), isError }
  }
  if (o.type === "json" || o.type === "error-json") {
    return { text: JSON.stringify(o.value ?? null), isError }
  }
  if (o.type === "content" && Array.isArray(o.value)) {
    // Media is returned separately by toolResultOutputMedia. A shell's exit,
    // signal or timeout notice is its own final block (OpenCode 2
    // shell/result.ts `notice`); all other text bytes concatenate unchanged.
    const blocks = o.value
    const text = blocks.reduce<string>((joined, c, index) => {
      if (!c || typeof c !== "object") return joined
      const cp = c as Record<string, unknown>
      const part = cp.type === "text" ? String(cp.text ?? "") : ""
      if (!part) return joined
      const hostNotice = (toolName === "shell" || toolName === "bash") && index === blocks.length - 1
        && /^(?:Command timed out[^\n]*\n)?Exit code: (?:[1-9]\d*(?: \(SIG[A-Z0-9]+\))?|unknown)$/.test(part)
      return hostNotice && joined && !joined.endsWith("\n") ? `${joined}\n${part}` : joined + part
    }, "")
    return { text, isError }
  }
  return { text: JSON.stringify(output), isError }
}

export function toolResultOutputMedia(output: unknown): unknown[] {
  if (!output || typeof output !== "object") return []
  const o = output as Record<string, unknown>
  if (o.type !== "content" || !Array.isArray(o.value)) return []
  return o.value.filter((part) => !!part && typeof part === "object" && (part as Record<string, unknown>).type !== "text")
}

export function extractSystemPrompt(prompt: LanguageModelV3CallOptions["prompt"]): string | undefined {
  const parts: string[] = []
  for (const m of prompt) {
    if (m.role === "system" && typeof m.content === "string") parts.push(m.content)
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined
}

/** Partial assistant output may grow on a host retry; it is not a new user turn. */
export function retryTurnKey(prompt: LanguageModelV3CallOptions["prompt"]): string {
  // A plugin's trailing host-note parts do not identify a user turn: they may
  // appear only on this request and disappear from the next request's history.
  // Normalize them for hashing only.
  const messages = prompt.filter(message => message.role !== "system" && !hostTailNote(message)).map(message => {
    if (message.role !== "user") return message
    let end = message.content.length
    while (end > 1 && hostTailNote({ role: "user", content: [message.content[end - 1]!] }) !== undefined) end--
    return end === message.content.length ? message : { ...message, content: message.content.slice(0, end) }
  })
  let end = messages.length
  while (end > 0 && messages[end - 1]!.role !== "user") end--
  return createHash("sha256").update(JSON.stringify(messages.slice(0, end), binaryDigest)).digest("hex")
}

/**
 * Hash attachment bytes instead of serializing them: JSON writes a typed array
 * as one property per byte (and a Buffer as a byte array via its toJSON).
 * `this[key]` is the value before toJSON, so Buffers are caught too.
 */
function binaryDigest(this: unknown, key: string, value: unknown): unknown {
  const raw = (this as Record<string, unknown> | null)?.[key] ?? value
  const bytes = raw instanceof Uint8Array ? raw
    : raw instanceof ArrayBuffer ? new Uint8Array(raw)
      : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : undefined
  if (!bytes) return value
  return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
}

/** All user messages after the last assistant/tool boundary form one live user turn. */
export function liveUserTurn(
  prompt: LanguageModelV3CallOptions["prompt"],
  opts?: { /** Leave out user messages whose text matches. */ omit?: (text: string) => boolean },
): { start: number; text: string } | undefined {
  let start = prompt.length
  while (start > 0 && (prompt[start - 1].role === "user" || prompt[start - 1].role === "system")) start--
  if (start === 0) while (start < prompt.length && prompt[start].role === "system") start++
  if (start === prompt.length) return undefined
  const texts = prompt.slice(start).flatMap((message) => {
    if (message.role !== "user" || hostTailNote(message)) return []
    const text = extractUserText(message as unknown as Record<string, unknown>)
    return opts?.omit?.(text) ? [] : [text]
  })
  return { start, text: texts.join("\n\n") || "." }
}

export function extractPromptHistory(
  prompt: LanguageModelV3CallOptions["prompt"],
  options: HistoryOptions = {},
): SeedHistoryMessage[] {
  return projectHistory(prompt, options, { isNote: hostTailNote, user: extractUserText, output: toolResultOutputToText })
}

export function extractUserText(lastUser: Record<string, unknown> | undefined): string {
  if (!lastUser) return "."
  const content = lastUser.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const texts: string[] = []
    for (const part of content) {
      const p = part as Record<string, unknown>
      if (p.type === "text" && typeof p.text === "string") texts.push(p.text)
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return "."
}
