import { createHash } from "node:crypto"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { parseEarlyRowToolCallId } from "../early-tool-rows.js"
import { hostTailNote, isSystemReminder } from "./host-notes.js"
import { rememberBounded } from "../values.js"

// A sticky Cursor conversation only knows what Cursor itself produced. When the
// host answers a turn with another model (another provider or a local model)
// and then comes back, resuming the old checkpoint hides that work from Cursor.
// A direct switch between two Cursor models is not foreign history: like the
// Cursor CLI, the next Run resumes the same conversation with the new model.
// Remember what this provider emitted in its most recent step per OpenCode
// session so the next fresh Run can tell whether the host's latest assistant
// turn is ours.

/** Mirrors MAX_TURN_STATE_SESSIONS; evicted sessions re-hydrate from disk. */
export const MAX_PROVENANCE_SESSIONS = 256
// Per-session footprint stays small: a step is identified by its first tool
// call ids and the first 4 KiB of its text (and of its reasoning plus text),
// which is enough to tell turns apart.
const MAX_TOOL_CALL_IDS = 64
const MAX_TEXT_CHARS = 4 * 1024

type Prompt = LanguageModelV3CallOptions["prompt"]
const HOST_SUMMARY_OPEN = "<conversation-checkpoint>\n"

/** Only counts and a digest survive the turn, never the user's request text. */
export type StepRequest = {
  users: number
  digest: string
  repeats: number
  summarized?: true
}

type EmittedStep = {
  /** A text-only final step can follow a separate assistant tool step. */
  precedingToolIds?: string[]
  /** Tool call ids emitted in the step. */
  toolCallIds: string[]
  /** Whitespace-free text emitted in the step (first 4 KiB). */
  text: string
  /**
   * Whitespace-free reasoning and text of the same step in emission order
   * (first 4 KiB). OpenCode 1.x replays a previous model's reasoning as text
   * parts after a model switch (`session/message-v2.ts` `differentModel`), and
   * OpenCode 2 does the same for an assistant message that ended in error.
   */
  textWithReasoning: string
  /** Exact text of a local tool acknowledgment the host may keep or drop. */
  settledToolNotice?: string
  /** A history import seeded this step with its tool results: no Run waits for them. */
  imported?: true
  request?: StepRequest
}

/** The latest assistant step a history import seeded. */
export type ImportedStep = { text: string; toolCallIds: readonly string[]; request?: StepRequest }

/** The latest non-empty step, as fields of the record itself. */
export type TurnProvenance = EmittedStep & {
  conversationId: string
  /** Host call ids whose late results cannot prove completion. */
  withdrawn?: string[]
  withdrawalOverflow?: true
  /**
   * The latest step has not finished: it is still streaming, or the host
   * stopped it. The host may keep only what it read of it, or drop it.
   */
  unfinished?: boolean
  /** The step before an unfinished one, which the host's history may still end on. */
  previous?: EmittedStep
  /** A turn ended and left tool results Cursor received outside this conversation's checkpoint. */
  checkpointIncomplete?: true
  /**
   * Cursor received tool results in a turn that has not ended, and no checkpoint
   * holds them yet. When that turn's Run is gone, only host history has them.
   */
  unsavedResults?: true
  /** Also recorded if the host stopped this step before it emitted anything. */
  begunRequest?: StepRequest
}

export type ForeignHistoryReason = "foreign-assistant"

type Entry = TurnProvenance & {
  /** A new host step began; its first content replaces the recorded step. */
  stepPending: boolean
}

const provenanceBySession = new Map<string, Entry>()

function normalizeText(text: string): string {
  return text.replace(/\s+/g, "")
}

export function isHostSummary(message: Prompt[number]): boolean {
  return message.role === "user" && Array.isArray(message.content)
    && message.content.some(part => part.type === "text" && part.text.startsWith(HOST_SUMMARY_OPEN))
}

function requestText(message: Prompt[number]): string | undefined {
  if (message.role !== "user" || !Array.isArray(message.content) || hostTailNote(message) || isHostSummary(message)) return
  // Plugins may append a reminder part only to the live request. Preserve
  // examples quoted inside the user's text when comparing the compacted copy.
  return normalizeText(message.content.flatMap(part => part.type === "text" && !isSystemReminder(part.text) ? [part.text] : []).join("\n"))
}

/** Count repeats backwards so a large prompt never needs a second full copy. */
export function stepRequest(prompt: Prompt, end = prompt.length): StepRequest | undefined {
  let latest: string | undefined
  let users = 0
  let repeats = 0
  for (let i = end - 1; i >= 0; i--) {
    const text = requestText(prompt[i]!)
    if (text === undefined) continue
    users++
    latest ??= text
    if (text === latest) repeats++
  }
  if (latest === undefined) return
  return { users, repeats, digest: createHash("sha256").update(latest).digest("hex").slice(0, 16) }
}

function touch(sessionKey: string, entry: Entry): Entry {
  rememberBounded(provenanceBySession, sessionKey, entry, MAX_PROVENANCE_SESSIONS)
  return entry
}

function entryFor(sessionKey: string, conversationId: string): Entry {
  const existing = provenanceBySession.get(sessionKey)
  if (existing && existing.conversationId === conversationId) return touch(sessionKey, existing)
  // A recovery Run can change conversations during a single host step.
  const begunRequest = existing?.begunRequest
  return touch(sessionKey, { conversationId, toolCallIds: [], text: "", textWithReasoning: "", stepPending: false,
    ...(begunRequest ? { begunRequest, request: begunRequest } : {}),
    ...withdrawals(existing) })
}

const MAX_WITHDRAWALS = 256
function withdrawals(value?: Partial<TurnProvenance>): Pick<TurnProvenance, "withdrawn" | "withdrawalOverflow"> {
  const ids = Array.isArray(value?.withdrawn) ? value.withdrawn : []
  const kept = ids.slice(0, MAX_WITHDRAWALS).filter(id => typeof id === "string" && id.length <= 512)
  return {
    ...(kept.length ? { withdrawn: kept } : {}),
    ...(value?.withdrawalOverflow || kept.length !== ids.length ? { withdrawalOverflow: true } : {}),
  }
}

export function recordWithdrawal(sessionKey: string, conversationId: string, callId: string): void {
  const current = provenanceBySession.get(sessionKey)
  if (current && current.conversationId !== conversationId) return
  const entry = entryFor(sessionKey, conversationId)
  const ids = entry.withdrawn ??= []
  if (ids.includes(callId)) return
  if (ids.length >= MAX_WITHDRAWALS || callId.length > 512) entry.withdrawalOverflow = true
  else ids.push(callId)
}

/** Keep uncertain calls out of completed history, even after the owning Run is gone. */
export function withdrawalStatus(sessionKey: string | undefined, id: string): "withdrawn" | "unconfirmed" | undefined {
  if (!sessionKey) return
  const entry = provenanceBySession.get(sessionKey)
  if (entry?.withdrawn?.includes(id)) return "withdrawn"
  if (entry?.withdrawalOverflow && /^cursor(?:_|-early_)/.test(id)) return "unconfirmed"
}

function appendCapped(value: string, delta: string): string {
  return value.length < MAX_TEXT_CHARS ? (value + delta).slice(0, MAX_TEXT_CHARS) : value
}

function hasContent(step: EmittedStep): boolean {
  return step.toolCallIds.length > 0 || !!step.text || !!step.textWithReasoning || !!step.settledToolNotice
}

function copyStep(step: EmittedStep): EmittedStep {
  return {
    ...(step.precedingToolIds?.length ? { precedingToolIds: [...step.precedingToolIds] } : {}),
    toolCallIds: [...step.toolCallIds],
    text: step.text,
    textWithReasoning: step.textWithReasoning,
    ...(step.settledToolNotice ? { settledToolNotice: step.settledToolNotice } : {}),
    ...(step.imported ? { imported: true } : {}),
    ...(step.request ? { request: step.request } : {}),
  }
}

function contentEntry(sessionKey: string, conversationId: string): Entry {
  const entry = entryFor(sessionKey, conversationId)
  if (entry.stepPending) {
    entry.previous = hasContent(entry) ? copyStep(entry) : undefined
    entry.stepPending = false
    entry.unfinished = true
    entry.toolCallIds = []
    delete entry.precedingToolIds
    entry.text = ""
    entry.textWithReasoning = ""
    delete entry.settledToolNotice
    delete entry.imported
    entry.request = entry.begunRequest
  }
  return entry
}

/**
 * Mark the start of one host step (one doStream). The previous step stays
 * recorded until this one emits content, because hosts drop empty assistant
 * turns from history.
 */
export function beginEmittedStep(sessionKey: string, conversationId: string, prompt?: Prompt): void {
  const entry = entryFor(sessionKey, conversationId)
  entry.stepPending = true
  entry.begunRequest = prompt && stepRequest(prompt)
}

export function beganWithRequest(sessionKey: string, prompt: Prompt, end: number): boolean {
  const begun = provenanceBySession.get(sessionKey)?.begunRequest
  const request = begun && stepRequest(prompt, end)
  return !!request && request.digest === begun.digest && request.users === begun.users && request.repeats === begun.repeats
}

/** OpenCode 2 replaces all previous turns with a user-shaped summary. */
export function noteHistorySummarized(sessionKey: string, conversationId: string): void {
  const entry = entryFor(sessionKey, conversationId)
  entry.request = { users: 0, digest: "", repeats: 0, ...entry.request, summarized: true }
}

/** Record one stream part this provider handed to the host. */
export function recordEmittedPart(
  sessionKey: string,
  conversationId: string,
  part: { type: string; delta?: unknown; toolCallId?: unknown },
): void {
  if ((part.type === "text-delta" || part.type === "reasoning-delta") && typeof part.delta === "string") {
    const delta = normalizeText(part.delta)
    if (!delta) return
    const entry = contentEntry(sessionKey, conversationId)
    entry.textWithReasoning = appendCapped(entry.textWithReasoning, delta)
    if (part.type === "text-delta") entry.text = appendCapped(entry.text, delta)
    return
  }
  if (part.type === "tool-call" && typeof part.toolCallId === "string" && part.toolCallId) {
    const entry = contentEntry(sessionKey, conversationId)
    if (entry.toolCallIds.length < MAX_TOOL_CALL_IDS) entry.toolCallIds.push(part.toolCallId)
  }
}

/** The host step's stream finished normally; an empty step leaves the previous one recorded. */
export function finishEmittedStep(sessionKey: string, conversationId: string): void {
  const entry = provenanceBySession.get(sessionKey)
  if (!entry || entry.conversationId !== conversationId || entry.stepPending) return
  entry.unfinished = false
  if (!entry.toolCallIds.length && entry.previous?.toolCallIds.length) {
    entry.precedingToolIds = [...entry.previous.toolCallIds]
  }
  entry.previous = undefined
}

/** The finished step goes on in the same host step (a progress-only continuation Run). */
export function resumeEmittedStep(sessionKey: string, conversationId: string): void {
  const entry = provenanceBySession.get(sessionKey)
  if (!entry || entry.conversationId !== conversationId || entry.stepPending) return
  entry.unfinished = true
}

/**
 * Bind provenance to the conversation a Run was opened on. A reminted
 * conversation can recognize the latest assistant step it actually imported.
 */
export function trackTurnProvenance(sessionKey: string, conversationId: string, imported?: ImportedStep): void {
  const entry = entryFor(sessionKey, conversationId)
  if (imported) {
    entry.text = appendCapped("", normalizeText(imported.text))
    entry.textWithReasoning = entry.text
    entry.toolCallIds = imported.toolCallIds.slice(0, MAX_TOOL_CALL_IDS)
    entry.imported = true
    entry.request = imported.request
    delete entry.precedingToolIds
  }
}

/** Tool results reached Cursor, or a checkpoint now holds every one it received. */
export function noteUnsavedResults(sessionKey: string, conversationId: string, unsaved: boolean): void {
  const entry = entryFor(sessionKey, conversationId)
  if (unsaved) entry.unsavedResults = true
  else delete entry.unsavedResults
}

/** The turn ended: results still unsaved now stay outside the conversation's checkpoint. */
export function endTurnResults(sessionKey: string, conversationId: string): void {
  const entry = provenanceBySession.get(sessionKey)
  if (entry?.conversationId !== conversationId || !entry.unsavedResults) return
  delete entry.unsavedResults
  entry.checkpointIncomplete = true
}

export function recordSettledToolNotice(sessionKey: string, conversationId: string, notice: string): boolean {
  const entry = entryFor(sessionKey, conversationId)
  const text = normalizeText(notice)
  if (entry.settledToolNotice === text) return false
  entry.settledToolNotice = text
  return true
}

export function getTurnProvenance(sessionKey: string): TurnProvenance | undefined {
  const entry = provenanceBySession.get(sessionKey)
  if (!entry) return undefined
  return {
    conversationId: entry.conversationId,
    ...withdrawals(entry),
    ...copyStep(entry),
    ...(entry.unfinished ? { unfinished: true } : {}),
    ...(entry.unfinished && entry.previous ? { previous: copyStep(entry.previous) } : {}),
    ...(entry.checkpointIncomplete ? { checkpointIncomplete: true } : {}),
    ...(entry.unsavedResults ? { unsavedResults: true } : {}),
    ...(entry.begunRequest ? { begunRequest: entry.begunRequest } : {}),
  }
}

export function restoreTurnProvenance(sessionKey: string, value: TurnProvenance): void {
  touch(sessionKey, {
    conversationId: value.conversationId,
    ...withdrawals(value),
    ...copyStep(value),
    ...(value.unfinished ? { unfinished: true } : {}),
    ...(value.unfinished && value.previous ? { previous: copyStep(value.previous) } : {}),
    ...(value.checkpointIncomplete ? { checkpointIncomplete: true } : {}),
    ...(value.unsavedResults ? { unsavedResults: true } : {}),
    ...(value.begunRequest ? { begunRequest: value.begunRequest } : {}),
    stepPending: false,
  })
}

export function forgetTurnProvenance(sessionKey: string): void {
  provenanceBySession.delete(sessionKey)
}

export function resetTurnProvenanceForTests(): void {
  provenanceBySession.clear()
}

export function serializeTurnProvenance(value: TurnProvenance): string {
  return JSON.stringify(value)
}

function parseRequest(value?: StepRequest): StepRequest | undefined {
  if (!value || !Number.isSafeInteger(value.users) || !Number.isSafeInteger(value.repeats)
    || value.repeats < 0 || value.users < value.repeats || typeof value.digest !== "string"
    || !/^[0-9a-f]{16}$/.test(value.digest) && !(value.summarized && !value.digest && value.users === 0)) return
  return { users: value.users, repeats: value.repeats, digest: value.digest, ...(value.summarized === true ? { summarized: true } : {}) }
}

function parseStep(value: Partial<EmittedStep>): EmittedStep {
  const request = parseRequest(value.request)
  return {
    ...(request ? { request } : {}),
    ...(Array.isArray(value.precedingToolIds) ? {
      precedingToolIds: value.precedingToolIds.filter((id): id is string => typeof id === "string").slice(0, MAX_TOOL_CALL_IDS),
    } : {}),
    toolCallIds: Array.isArray(value.toolCallIds)
      ? value.toolCallIds.filter((id): id is string => typeof id === "string").slice(0, MAX_TOOL_CALL_IDS)
      : [],
    text: typeof value.text === "string" ? value.text.slice(0, MAX_TEXT_CHARS) : "",
    textWithReasoning: typeof value.textWithReasoning === "string"
      ? value.textWithReasoning.slice(0, MAX_TEXT_CHARS)
      : "",
    ...(typeof value.settledToolNotice === "string"
      ? { settledToolNotice: value.settledToolNotice.slice(0, MAX_TEXT_CHARS) }
      : {}),
    ...(value.imported === true ? { imported: true } : {}),
  }
}

export function parseTurnProvenance(raw: string): TurnProvenance | undefined {
  try {
    const value = JSON.parse(raw) as Partial<TurnProvenance>
    if (typeof value.conversationId !== "string" || !value.conversationId) return undefined
    const unfinished = value.unfinished === true
    const begunRequest = parseRequest(value.begunRequest)
    const previous = unfinished && value.previous && typeof value.previous === "object"
      ? parseStep(value.previous)
      : undefined
    return {
      conversationId: value.conversationId,
      ...withdrawals(value),
      ...parseStep(value),
      ...(begunRequest ? { begunRequest } : {}),
      ...(unfinished ? { unfinished } : {}),
      ...(previous ? { previous } : {}),
      ...(value.checkpointIncomplete === true ? { checkpointIncomplete: true } : {}),
      ...(value.unsavedResults === true ? { unsavedResults: true } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Decide whether the host history moved past this Cursor conversation.
 * Returns undefined when there is no evidence either way (no record for this
 * conversation, or no assistant turn yet), so unknown state never forces a
 * rebase.
 */
export function detectForeignHistory(input: {
  sessionKey: string | undefined
  conversationId: string
  prompt: LanguageModelV3CallOptions["prompt"]
}): ForeignHistoryReason | undefined {
  if (!input.sessionKey) return undefined
  const entry = provenanceBySession.get(input.sessionKey)
  if (!entry || entry.conversationId !== input.conversationId) return undefined

  let lastAssistant: (typeof input.prompt)[number] | undefined
  let previous = -1
  for (let i = input.prompt.length - 1; i >= 0; i--) {
    if (input.prompt[i]!.role === "assistant") {
      lastAssistant = input.prompt[i]
      previous = i - 1
      break
    }
  }
  if (!lastAssistant || !Array.isArray(lastAssistant.content)) return undefined
  const assistantIndex = previous + 1

  const toolCallIds: string[] = []
  let text = ""
  let textWithReasoning = ""
  for (const part of lastAssistant.content as unknown as Array<Record<string, unknown>>) {
    if (part.type === "tool-call" && typeof part.toolCallId === "string") toolCallIds.push(part.toolCallId)
    if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
      const normalized = normalizeText(part.text)
      textWithReasoning += normalized
      if (part.type === "text") text += normalized
    }
  }
  // A turn carrying only typed reasoning gives no evidence either way.
  if (toolCallIds.length === 0 && !text) return undefined
  const host = { toolCallIds, text: text.slice(0, MAX_TEXT_CHARS), textWithReasoning: textWithReasoning.slice(0, MAX_TEXT_CHARS) }
  while (previous >= 0 && input.prompt[previous]?.role === "tool") previous--
  const prior = input.prompt[previous]
  const preceding = prior?.role === "assistant" && Array.isArray(prior.content)
    ? prior.content.flatMap(part => part.type === "tool-call" ? [part.toolCallId] : []) : []
  const answeredElsewhere = (step: EmittedStep): boolean => {
    if (!step.imported) {
      for (let i = previous; i >= 0; i--) {
        const message = input.prompt[i]!
        if (message.role === "user" && !hostTailNote(message)) break
        if (message.role === "assistant" && Array.isArray(message.content) && message.content.some(part =>
          part.type === "tool-call" && typeof part.toolCallId === "string"
          && !part.toolCallId.startsWith("cursor_") && !parseEarlyRowToolCallId(part.toolCallId)
          && !step.precedingToolIds?.includes(part.toolCallId))) return true
      }
    }
    const answered = step.request
    if (!answered) return false
    if (answered.summarized && input.prompt.slice(0, assistantIndex).some(isHostSummary)) return true
    const request = stepRequest(input.prompt, assistantIndex)
    if (!request) return false
    // The host can remove reminders or insert notes while redisplaying a turn.
    return request.digest === answered.digest ? request.repeats > answered.repeats : request.users > answered.users
  }
  const matchesStep = (step: EmittedStep) => {
    if (step.precedingToolIds && preceding.some(id => !step.precedingToolIds!.includes(id))) return false
    if (toolCallIds.length) return sameStep(step, host)
    return step.settledToolNotice === textWithReasoning || (sameStep(step, host) && !answeredElsewhere(step))
  }
  // Compare against the latest step only: a foreign "Done." must not match an
  // older Cursor turn that happened to contain the same words.
  if (matchesStep(entry)) return undefined
  if (entry.unfinished) {
    // A stopped step: the host drops it when it holds nothing, so its history
    // still ends on the step before. Otherwise it keeps what it had read,
    // which can miss the last parts this provider emitted.
    if (entry.previous && matchesStep(entry.previous)) return undefined
    // A tool call this provider did not emit makes the turn someone else's.
    if (host.toolCallIds.length === 0 && !answeredElsewhere(entry)) {
      if (host.text && entry.text.startsWith(host.text)) return undefined
      if (host.textWithReasoning && entry.textWithReasoning.startsWith(host.textWithReasoning)) return undefined
    }
  }
  return "foreign-assistant"
}

function sameStep(step: EmittedStep, host: EmittedStep): boolean {
  if (host.toolCallIds.length) return host.toolCallIds.every((id) => step.toolCallIds.includes(id))
  // Same model: the host keeps our reasoning typed, so its text parts match our
  // text. After a model switch OpenCode 1.x replays that reasoning as text
  // parts in place, so the turn matches our reasoning and text in emission order.
  if (step.text && host.text === step.text) return true
  return !!step.textWithReasoning && host.textWithReasoning === step.textWithReasoning
}
