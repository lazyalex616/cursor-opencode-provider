/**
 * The one owner of a Run's inbound frames. Every reader of a pumping, held or
 * draining Run goes through this module: the shared iterator read
 * (`pendingFrameRead`), the pushback slot and the held queue, decoding, the
 * channel a frame belongs to, and the per-turn frame event log.
 *
 * Only this module calls `session.frames.next()` or changes those slots, so a
 * read retained across a timeout, a frame handed back on Stop and frames held
 * while the host runs tools keep one arrival order for whichever reader runs next.
 */

import { createHash } from "node:crypto"
import { CursorTransportError } from "./errors.js"
import { decodeFramePayload, FrameSizeError, MAX_FRAME_BYTES } from "./protocol/framing.js"
import { decodeMessage } from "./protocol/messages.js"
import { readAllFieldsStrict, type StrictRawField } from "./protocol/struct.js"
import { analyzeReplayFrame, SERVER_MESSAGE_TTFT, soleExecAbortId, type ReplayBarrierReason, type ReplayToolLifecycle } from "./replay-safety.js"
import { frameArrival } from "./transport/connect.js"
import type { CursorSession, Frame } from "./session.js"

// ── Reading ──

type FrameRead = Promise<IteratorResult<Frame>>
type SettledRead = { ok: true; result: IteratorResult<Frame> } | { ok: false; error: unknown }

/** The iterator each shared read was taken from; a read from a replaced stream is never delivered. */
const readSources = new WeakMap<FrameRead, AsyncIterator<Frame>>()
const STOPPED = Symbol("stopped")

/**
 * Read one frame, retaining ownership of the iterator read when a timeout
 * wins. The pushback slot comes first, then held frames, then the shared read,
 * so a continuation cannot overtake a late frame (or discard its EOF/error).
 */
export function readSessionFrame(session: CursorSession): Promise<IteratorResult<Frame>>
export function readSessionFrame(
  session: CursorSession,
  timeoutMs: number,
): Promise<IteratorResult<Frame> | { done: true; timedOut: true }>
export async function readSessionFrame(
  session: CursorSession,
  timeoutMs?: number,
): Promise<IteratorResult<Frame> | { done: true; timedOut: true }> {
  if (timeoutMs === undefined) return readSessionFrameUntil(session)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
  })
  try {
    return await readSessionFrameUntil(session, timeout)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Read one frame unless `stop` settles first: resolved, the read timed out;
 * rejected, its error is thrown. Either way the shared read stays for the next
 * reader. A frame goes only to the reader that takes it out of the shared
 * slot. A reader that loses the read to another, or whose read came from a
 * stream since replaced or discarded, reads again; it never returns that
 * read's frame, error or end. A read discarded by a local close throws.
 */
export function readSessionFrameUntil(session: CursorSession): Promise<IteratorResult<Frame>>
export function readSessionFrameUntil(
  session: CursorSession,
  stop: Promise<unknown>,
): Promise<IteratorResult<Frame> | { done: true; timedOut: true }>
export async function readSessionFrameUntil(
  session: CursorSession,
  stop?: Promise<unknown>,
): Promise<IteratorResult<Frame> | { done: true; timedOut: true }> {
  for (;;) {
    const queued = takeQueuedFrame(session)
    if (queued) return { done: false, value: queued }
    const read = sharedFrameRead(session)
    const settled = read.then(
      (result): SettledRead => ({ ok: true, result }),
      (error: unknown): SettledRead => ({ ok: false, error }),
    )
    const outcome = stop ? await Promise.race([settled, stop.then((): typeof STOPPED => STOPPED)]) : await settled
    if (outcome === STOPPED) return { done: true, timedOut: true }
    if (claimSharedRead(session, read)) {
      if (outcome.ok) return outcome.result
      throw outcome.error
    }
    if (session.closed) {
      throw session.closeError ?? new CursorTransportError("Cursor Run closed locally while a frame read was pending", {
        transient: false,
        replaySafe: false,
      })
    }
  }
}

function takeQueuedFrame(session: CursorSession): Frame | undefined {
  if (session.pushbackFrame) {
    const value = session.pushbackFrame
    session.pushbackFrame = undefined
    return value
  }
  return session.heldFrames?.shift()
}

/**
 * The shared iterator read on the current stream. A reader that starts while
 * another still waits awaits the same frame; a rejection is kept for the next
 * reader instead of surfacing as an unhandled promise.
 */
export function sharedFrameRead(session: CursorSession): FrameRead {
  const current = session.pendingFrameRead
  if (current && readSources.get(current) === session.frames) return current
  const read = session.frames.next()
  readSources.set(read, session.frames)
  void read.catch(() => {})
  session.pendingFrameRead = read
  return read
}

/**
 * Take `read` out of the shared slot. False when another reader already took
 * it, or when it came from a stream that has since been replaced: its frame
 * belongs to nobody.
 */
export function claimSharedRead(session: CursorSession, read: FrameRead): boolean {
  if (session.pendingFrameRead !== read) return false
  session.pendingFrameRead = undefined
  return readSources.get(read) === session.frames
}

/** Give a frame, or the end of the stream, back so the next reader sees it first. */
export function returnFrame(session: CursorSession, read: IteratorResult<Frame>): void {
  if (!read.done) {
    session.pushbackFrame = read.value
    return
  }
  const end = Promise.resolve(read)
  readSources.set(end, session.frames)
  session.pendingFrameRead = end
}

/** Queue `frames` ahead of everything not yet read, the pushback slot included. */
export function requeueAhead(session: CursorSession, frames: readonly Frame[]): void {
  const queued = session.heldFrames ?? []
  if (session.pushbackFrame) queued.unshift(session.pushbackFrame)
  session.pushbackFrame = undefined
  session.heldFrames = [...frames, ...queued]
}

/**
 * Keep a frame the held-Run reader took for the next pump; returns the queue
 * length. `abortId` is what the reader already decided: the exec a sole abort
 * withdraws, or null for any other frame.
 */
export function holdForPump(session: CursorSession, frame: Frame, abortId?: number | null): number {
  if (abortId !== undefined) queuedAborts.set(frame, abortId)
  ;(session.heldFrames ??= []).push(frame)
  return session.heldFrames.length
}

/** Per queued frame, decided once and held weakly: the exec a sole abort withdraws, or null. */
const queuedAborts = new WeakMap<Frame, number | null>()

/** The exec a queued frame withdraws when it is a sole exec abort; no frame is decoded twice. */
export function queuedExecAbortId(frame: Frame): number | undefined {
  let id = queuedAborts.get(frame)
  if (id === undefined) {
    id = execAbortIdOf(frame)
    queuedAborts.set(frame, id)
  }
  return id ?? undefined
}

function execAbortIdOf(frame: Frame): number | null {
  if (frame.flags & 0x02) return null
  // Timing may precede the abort. Skip unrelated uncompressed frames without decoding them.
  if (!(frame.flags & 0x01)) {
    const first = frame.payload[0]
    if (first !== ((ASM_EXEC_SERVER_CONTROL_FIELD << 3) | 2) && first !== ((SERVER_MESSAGE_TTFT << 3) | 2)) return null
  }
  try {
    return soleExecAbortId(decodeFramePayload(frame)) ?? null
  } catch {
    return null
  }
}

export function heldFrameCount(session: CursorSession): number {
  return session.heldFrames?.length ?? 0
}

/** Account for both compressed bytes and small decoded payloads retained by the
 * decoder. Recheck the actual bounded queue: abort handling can splice it. */
export function fitsHeldQueue(session: CursorSession, next: Frame, limit = MAX_FRAME_BYTES): boolean {
  const retained = (frame: Frame) => {
    const decoded = decodedFrames.get(frame)
    const extra = decoded?.kind === "message" && decoded.payload !== frame.payload ? decoded.payload.length : 0
    return frame.payload.length + extra
  }
  let remaining = limit - retained(next)
  for (const frame of session.heldFrames ?? []) {
    remaining -= retained(frame)
    if (remaining < 0) return false
  }
  return remaining >= 0
}

/**
 * Remove the held frames `take` accepts, in arrival order. `take` runs on each
 * frame in turn, so a side effect it applies is visible to the next decision.
 */
export function takeHeldFrames(session: CursorSession, take: (frame: Frame) => boolean): void {
  const queued = session.heldFrames
  if (!queued?.length) return
  for (let index = 0; index < queued.length;) {
    if (take(queued[index]!)) queued.splice(index, 1)
    else index++
  }
}

/** A replaced or closed stream: nothing read from the old one may reach a pump. */
export function discardUnreadFrames(session: CursorSession): void {
  session.pendingFrameRead = undefined
  session.pushbackFrame = undefined
  session.heldFrames = undefined
}

// ── Decoding ──

export const ASM_INTERACTION_UPDATE_FIELD = 1
export const ASM_EXEC_SERVER_MESSAGE_FIELD = 2
export const ASM_CHECKPOINT_UPDATE_FIELD = 3
export const ASM_KV_SERVER_MESSAGE_FIELD = 4
export const ASM_EXEC_SERVER_CONTROL_FIELD = 5
export const ASM_INTERACTION_QUERY_FIELD = 7
export const INTERACTION_UPDATE_HEARTBEAT_FIELD = 13
const EXEC_SERVER_MESSAGE_ID_FIELD = 1
const EXEC_WRITE_ARGS_FIELD = 3
/** agent.v1 `WriteArgs.part_of_another_tool_call` (`WriteStepOf`). */
export const WRITE_ARGS_STEP_OF_FIELD = 1001

/** Must-reply server channels (ExecClient/KvClient/InteractionResponse). */
export type ResponseRequiredChannel = "exec" | "kv" | "interaction" | "multiple"

const RESPONSE_REQUIRED_CHANNEL_BY_FIELD = new Map<number, Exclude<ResponseRequiredChannel, "multiple">>([
  [ASM_EXEC_SERVER_MESSAGE_FIELD, "exec"],
  [ASM_KV_SERVER_MESSAGE_FIELD, "kv"],
  [ASM_INTERACTION_QUERY_FIELD, "interaction"],
])

// Transport payloads are immutable. Share only their strict outer wire walk;
// nested schemas still make their own checks for duplicates and unknown fields.
const envelopes = new WeakMap<Uint8Array, StrictRawField[]>()
export function envelopeFields(payload: Uint8Array): StrictRawField[] | undefined {
  return envelopes.get(payload) ?? readAllFieldsStrict(payload)
}

/** A replay-safe setup frame has exactly one control channel. A heartbeat
 * also has to be the only interaction update. */
export function isSoleControlFrame(payload: Uint8Array): boolean {
  const fields = envelopeFields(payload)
  if (fields?.length !== 1) return false
  const field = fields[0]!
  if (field.wt !== 2) return false
  if (field.fn === ASM_KV_SERVER_MESSAGE_FIELD || field.fn === ASM_CHECKPOINT_UPDATE_FIELD) return true
  if (field.fn === ASM_EXEC_SERVER_CONTROL_FIELD) return soleExecAbortId(payload) !== undefined
  if (field.fn !== ASM_INTERACTION_UPDATE_FIELD || !field.bytes) return false
  const update = readAllFieldsStrict(field.bytes)
  return update?.length === 1 && update[0]!.fn === INTERACTION_UPDATE_HEARTBEAT_FIELD && update[0]!.wt === 2
}

/** The must-reply channel a payload asks on, read from raw fields so an undecodable request still gets its failure. */
export function responseRequiredChannel(payload: Uint8Array): ResponseRequiredChannel | undefined {
  const fields = envelopeFields(payload)
  if (fields) {
    const channels = fields
      .map((field) => RESPONSE_REQUIRED_CHANNEL_BY_FIELD.get(field.fn))
      .filter((channel): channel is Exclude<ResponseRequiredChannel, "multiple"> => !!channel)
    if (channels.length > 1) return "multiple"
    return channels[0]
  }
  // Request tags are single-byte because all must-reply top-level fields are <16.
  const tag = payload[0]
  return tag !== undefined ? RESPONSE_REQUIRED_CHANNEL_BY_FIELD.get(tag >> 3) : undefined
}

/**
 * What `WriteArgs.part_of_another_tool_call` said, from the raw bytes: absent,
 * one value (possibly 0, possibly repeated), conflicting values, or bytes the
 * strict walk rejected. This is the authority: protobuf decoding keeps only
 * the last value and misreads a wrong wire type. Conflicting values keep the
 * first `MAX_WRITE_STEP_VALUES` distinct ones and the count of all.
 */
export type WriteStepEvidence =
  | { state: "absent" }
  | { state: "value"; value: bigint; repeated: boolean }
  | { state: "contradictory"; values: bigint[]; count: number }
  | { state: "unreadable" }

export const MAX_WRITE_STEP_VALUES = 8

export type WriteStepKind = "absent" | "unspecified" | "generate-image" | "edit" | "unknown" | "contradictory" | "unreadable"

export function writeStepKind(evidence: WriteStepEvidence): WriteStepKind {
  if (evidence.state !== "value") return evidence.state
  if (evidence.value === 0n) return "unspecified"
  if (evidence.value === 1n) return "generate-image"
  if (evidence.value === 2n) return "edit"
  return "unknown"
}

function lengthDelimited(fields: StrictRawField[], fieldNumber: number): Uint8Array[] {
  return fields.filter((field) => field.fn === fieldNumber && field.wt === 2 && field.bytes).map((field) => field.bytes!)
}

/**
 * The write-step evidence of an exec write frame. Undefined only when the
 * strict walk read the whole frame and found no write; bytes it cannot walk
 * are `unreadable`, never absent.
 */
export function readWriteStep(payload: Uint8Array): WriteStepEvidence | undefined {
  const top = envelopeFields(payload)
  if (!top) return { state: "unreadable" }
  const execs = lengthDelimited(top, ASM_EXEC_SERVER_MESSAGE_FIELD)
  if (execs.length === 0) return undefined
  const writes: Uint8Array[] = []
  for (const bytes of execs) {
    const exec = readAllFieldsStrict(bytes)
    if (!exec) return { state: "unreadable" }
    writes.push(...lengthDelimited(exec, EXEC_WRITE_ARGS_FIELD))
  }
  if (writes.length === 0) return undefined
  const distinct: bigint[] = []
  let count = 0
  let moreDistinct = false
  for (const bytes of writes) {
    const args = readAllFieldsStrict(bytes)
    if (!args) return { state: "unreadable" }
    for (const field of args) {
      if (field.fn !== WRITE_ARGS_STEP_OF_FIELD) continue
      if (field.wt !== 0 || field.varint === undefined) return { state: "unreadable" }
      count += 1
      if (distinct.includes(field.varint)) continue
      if (distinct.length < MAX_WRITE_STEP_VALUES) distinct.push(field.varint)
      else moreDistinct = true
    }
  }
  if (count === 0) return { state: "absent" }
  if (distinct.length > 1 || moreDistinct) return { state: "contradictory", values: distinct, count }
  return { state: "value", value: distinct[0]!, repeated: count > 1 }
}

export type AgentServerFrame = {
  asm: Record<string, unknown>
  interactionUpdate?: Record<string, unknown>
  execServerMessage?: Record<string, unknown>
  kv?: Record<string, unknown>
  execControl?: Record<string, unknown>
  interactionQuery?: Record<string, unknown>
  checkpoint?: unknown
  /** Present on exec write frames only. */
  writeStep?: WriteStepEvidence
}

export type ServerFrame =
  /** The Connect end-of-stream envelope; `undecodable` when its payload could not be decompressed. */
  | { kind: "end-stream"; frame: Frame; text: string; undecodable: boolean }
  | { kind: "gzip-failed"; frame: Frame; error: Error }
  /** Decompressed but not a valid AgentServerMessage. */
  | { kind: "undecodable"; frame: Frame; payload: Uint8Array }
  | { kind: "message"; frame: Frame; payload: Uint8Array; message: AgentServerFrame }

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined
}

// Held and released frames keep their wire identity. Share the immutable
// decode, never the permission decision or the mutable host arguments. Avoid
// retaining an extra large decompressed payload behind a queued frame.
const decodedFrames = new WeakMap<Frame, ServerFrame>()
export function decodeServerFrame(frame: Frame): ServerFrame {
  const cached = decodedFrames.get(frame)
  if (cached) return cached
  const decoded = decodeWireFrame(frame)
  if (decoded.kind === "message" && decoded.payload.length <= 64 * 1024) decodedFrames.set(frame, decoded)
  return decoded
}

function decodeWireFrame(frame: Frame): ServerFrame {
  if (frame.flags & 0x02) {
    if (frame.payload.length === 0) return { kind: "end-stream", frame, text: "", undecodable: false }
    try {
      return { kind: "end-stream", frame, text: new TextDecoder().decode(decodeFramePayload(frame)), undecodable: false }
    } catch (error) {
      if (error instanceof FrameSizeError) return { kind: "gzip-failed", frame, error }
      return { kind: "end-stream", frame, text: "", undecodable: true }
    }
  }
  let payload: Uint8Array
  try {
    payload = decodeFramePayload(frame)
  } catch (error) {
    return { kind: "gzip-failed", frame, error: error as Error }
  }
  let asm: Record<string, unknown>
  try {
    asm = decodeMessage<Record<string, unknown>>("AgentServerMessage", payload)
  } catch {
    return { kind: "undecodable", frame, payload }
  }
  const message: AgentServerFrame = {
    asm,
    interactionUpdate: record(asm.interaction_update),
    execServerMessage: record(asm.exec_server_message),
    kv: record(asm.kv_server_message),
    execControl: record(asm.exec_server_control_message),
    interactionQuery: record(asm.interaction_query),
    checkpoint: asm.conversation_checkpoint_update,
  }
  const fields = readAllFieldsStrict(payload)
  if (fields && fields.length <= 64) envelopes.set(payload, fields)
  if (message.execServerMessage) {
    // A write the schema decoded but the strict walk cannot confirm stays unreadable.
    const decodedWrite = message.execServerMessage.write_args !== undefined
    const writeStep = readWriteStep(payload)
    if (writeStep && (writeStep.state !== "unreadable" || decodedWrite)) message.writeStep = writeStep
    else if (decodedWrite) message.writeStep = { state: "unreadable" }
  }
  return { kind: "message", frame, payload, message }
}

// ── Held-Run classification ──

export type HeldControlFrame =
  | { kind: "heartbeat" }
  | { kind: "tool-lifecycle"; lifecycle: ReplayToolLifecycle }
  | { kind: "kv"; kv: Record<string, unknown> }
  | { kind: "exec-control"; control: Record<string, unknown> }

/**
 * Frames the held-Run reader handles on its own channel: heartbeats, KV and a
 * sole exec abort, plus tool lifecycle frames it observes and still queues.
 * An abort can carry timing. Other channels still require a single field.
 */
export function heldControlFrame(decoded: ServerFrame, observeToolLifecycle = false): HeldControlFrame | undefined {
  if (decoded.kind !== "message" && decoded.kind !== "undecodable") return undefined
  if (decoded.kind === "message" && decoded.message.execControl) {
    const id = soleExecAbortId(decoded.payload)
    return id !== undefined ? { kind: "exec-control", control: { abort: { id } } } : undefined
  }
  const fields = envelopeFields(decoded.payload)
  if (!fields || fields.length !== 1 || fields[0]!.wt !== 2) return undefined
  const field = fields[0]!
  if (field.fn === ASM_INTERACTION_UPDATE_FIELD) {
    const update = field.bytes ? readAllFieldsStrict(field.bytes) : undefined
    const heartbeat = update?.length === 1
      && update[0]!.fn === INTERACTION_UPDATE_HEARTBEAT_FIELD
      && update[0]!.wt === 2
    if (heartbeat) return { kind: "heartbeat" }
    if (!observeToolLifecycle || !update?.some(({ fn }) => fn === 2 || fn === 3)) return undefined
  } else if (field.fn !== ASM_KV_SERVER_MESSAGE_FIELD) return undefined
  if (decoded.kind !== "message") return undefined
  const { interactionUpdate, kv } = decoded.message
  if (interactionUpdate) {
    const lifecycle = analyzeReplayFrame(decoded.payload, { interactionUpdate }, fields).toolLifecycle
    return lifecycle ? { kind: "tool-lifecycle", lifecycle } : undefined
  }
  return kv ? { kind: "kv", kv } : undefined
}

// ── Per-turn frame events ──

/** Frames one turn may record before automatic replay of that turn is refused. */
export const MAX_TURN_FRAME_EVENTS = 2_048
export const FRAME_EVENT_OVERFLOW: ReplayBarrierReason = "frame-event-overflow"

/**
 * The minimum needed to correlate a frame with its turn, attempt and exec or
 * call: no text, image bytes, arguments or credentials.
 */
export type FrameEvent = {
  /** Order in which this Run's readers took the frame. */
  seq: number
  /** Order in which the transport received it (`frameArrival`). */
  arrival?: number
  turn: number
  /** Run id of the attempt that read it, or the session id before one is known. */
  attempt: string
  channel: string
  execId?: number
  callId?: string
  state?: string
}

const INTERACTION_UPDATE_NAMES = new Map<number, string>([
  [1, "text_delta"], [2, "tool_call_started"], [3, "tool_call_completed"], [4, "thinking_delta"],
  [5, "thinking_completed"], [6, "user_message_appended"], [7, "partial_tool_call"], [9, "summary"],
  [10, "summary_started"], [11, "summary_completed"], [13, "heartbeat"], [14, "turn_ended"],
  [15, "tool_call_delta"], [16, "step_started"], [17, "step_completed"], [23, "context_injection_state"],
  [27, "tool_requests_listed"],
])
const EXEC_ARGS_NAMES = new Map<number, string>([
  [2, "shell"], [3, "write"], [4, "delete"], [5, "grep"], [7, "read"], [8, "ls"], [10, "request_context"],
  [11, "mcp"], [14, "shell_stream"], [16, "background_shell_spawn"], [17, "list_mcp_resources"],
  [18, "read_mcp_resource"], [28, "subagent"], [36, "mcp_state"], [44, "git_diff"],
])
const CALL_ID_UPDATES = new Set([2, 3, 7, 15])

/** A binary write exec's decision (`src/write-decision.ts`): fixed vocabulary, no paths or bytes. */
export type WriteDecisionRecord = {
  execId: number
  kind: string
  reason: string
}

/** Write decisions one turn keeps; later ones are only traced. */
export const MAX_TURN_WRITE_DECISIONS = 256

export class TurnFrameEvents {
  events: FrameEvent[] = []
  decisions: WriteDecisionRecord[] = []
  turn = 1
  overflowed = false
  dropped = 0
  private seq = 0
  private readonly seen = new WeakSet<Frame>()

  /** Record a frame once; returns true when this frame is the one that overflows the turn. */
  add(frame: Frame, event: Omit<FrameEvent, "seq" | "turn">): boolean {
    if (this.seen.has(frame)) return false
    this.seen.add(frame)
    this.seq += 1
    if (this.events.length >= MAX_TURN_FRAME_EVENTS) {
      this.dropped += 1
      if (this.overflowed) return false
      this.overflowed = true
      return true
    }
    this.events.push({ seq: this.seq, turn: this.turn, ...event })
    return false
  }

  /** The turn ended: release its events and start the next turn. */
  endTurn(): void {
    this.events = []
    this.decisions = []
    this.overflowed = false
    this.dropped = 0
    this.turn += 1
  }
}

function utf8Field(bytes: Uint8Array | undefined, fieldNumber: number): string | undefined {
  const fields = bytes ? readAllFieldsStrict(bytes) : undefined
  const field = fields?.find((item) => item.fn === fieldNumber && item.wt === 2 && item.bytes)
  return field ? new TextDecoder().decode(field.bytes) : undefined
}

function varintField(bytes: Uint8Array | undefined, fieldNumber: number): number | undefined {
  const fields = bytes ? readAllFieldsStrict(bytes) : undefined
  const value = fields?.find((item) => item.fn === fieldNumber && item.wt === 0)?.varint
  return value !== undefined && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined
}

function writeStepState(evidence: WriteStepEvidence): string {
  const kind = writeStepKind(evidence)
  if (evidence.state === "value") return `step:${kind}:${evidence.value}${evidence.repeated ? ":repeated" : ""}`
  if (evidence.state === "contradictory") return `step:contradictory:${evidence.values.join(",")}:count=${evidence.count}`
  return `step:${kind}`
}

/** Call ids are Cursor's to choose; an event keeps at most this many characters of one. */
export const MAX_FRAME_EVENT_ID_LENGTH = 128
const MAX_FRAME_EVENT_FIELDS = 8

/** A long id keeps its start and a digest of the whole, so distinct ids stay distinct. */
function boundedId(id: string): string {
  if (id.length <= MAX_FRAME_EVENT_ID_LENGTH) return id
  return `${id.slice(0, 64)}~sha256:${createHash("sha256").update(id).digest("hex").slice(0, 16)}:len=${id.length}`
}

function fieldList(fields: StrictRawField[]): string {
  const numbers = [...new Set(fields.map((item) => item.fn))]
  const shown = numbers.slice(0, MAX_FRAME_EVENT_FIELDS).join(",")
  return numbers.length > MAX_FRAME_EVENT_FIELDS ? `${shown},+${numbers.length - MAX_FRAME_EVENT_FIELDS}` : shown
}

/** Channel, exec id, call id and state of a decoded frame, from its raw fields. */
export function describeServerFrame(decoded: ServerFrame): Omit<FrameEvent, "seq" | "turn" | "attempt" | "arrival"> {
  if (decoded.kind === "end-stream") return { channel: "end-stream" }
  if (decoded.kind === "gzip-failed") return { channel: "gzip-failed" }
  if (decoded.kind === "undecodable") {
    const required = responseRequiredChannel(decoded.payload)
    return { channel: "malformed", ...(required ? { state: `required:${required}` } : {}) }
  }
  const top = envelopeFields(decoded.payload)
  const field = top?.length === 1 ? top[0]! : undefined
  if (!field) return { channel: top ? `multiple:${fieldList(top)}` : "unreadable" }
  switch (field.fn) {
    case ASM_INTERACTION_UPDATE_FIELD: {
      const inner = field.bytes ? readAllFieldsStrict(field.bytes) : undefined
      const update = inner?.length === 1 ? inner[0]! : undefined
      if (!update) return { channel: "interaction" }
      const callId = CALL_ID_UPDATES.has(update.fn) ? utf8Field(update.bytes, 1) : undefined
      return {
        channel: `interaction.${INTERACTION_UPDATE_NAMES.get(update.fn) ?? `#${update.fn}`}`,
        ...(callId ? { callId: boundedId(callId) } : {}),
      }
    }
    case ASM_EXEC_SERVER_MESSAGE_FIELD: {
      const exec = field.bytes ? readAllFieldsStrict(field.bytes) : undefined
      const args = exec?.find((item) => item.fn !== EXEC_SERVER_MESSAGE_ID_FIELD && item.wt === 2 && EXEC_ARGS_NAMES.has(item.fn))
      const execId = varintField(field.bytes, EXEC_SERVER_MESSAGE_ID_FIELD)
      const writeStep = decoded.message.writeStep
      return {
        channel: `exec.${args ? EXEC_ARGS_NAMES.get(args.fn) : "other"}`,
        ...(execId !== undefined ? { execId } : {}),
        ...(writeStep ? { state: writeStepState(writeStep) } : {}),
      }
    }
    case ASM_CHECKPOINT_UPDATE_FIELD:
      return { channel: "checkpoint" }
    case ASM_KV_SERVER_MESSAGE_FIELD:
      return { channel: "kv" }
    case ASM_EXEC_SERVER_CONTROL_FIELD: {
      const execId = soleExecAbortId(decoded.payload)
      return { channel: "exec-control", ...(execId !== undefined ? { execId, state: "abort" } : {}) }
    }
    case ASM_INTERACTION_QUERY_FIELD:
      return { channel: "interaction-query" }
    default:
      return { channel: `#${field.fn}` }
  }
}

/**
 * Record a frame in its turn's event log, once however often it is queued and
 * redelivered. The frame that overflows the turn sets a stateful barrier on the
 * Run (and on `attempt`, the pumping attempt, when there is one): the turn may
 * not be replayed automatically. Pending execs are untouched.
 */
export function noteServerFrame(
  session: CursorSession,
  decoded: ServerFrame,
  attempt?: { markBarrier(reason: ReplayBarrierReason): void },
): void {
  const log = session.frameEvents ??= new TurnFrameEvents()
  const arrival = frameArrival(decoded.frame)
  const overflowed = log.add(decoded.frame, {
    ...(arrival !== undefined ? { arrival } : {}),
    attempt: session.runId ?? session.sessionId,
    ...describeServerFrame(decoded),
  })
  if (!overflowed) return
  const state = session.replaySafety ??= {}
  state.statefulBarrier ??= FRAME_EVENT_OVERFLOW
  state.historyRebaseUnsafe = true
  attempt?.markBarrier(FRAME_EVENT_OVERFLOW)
}

/** Keep a write decision with the turn's frame events, up to the turn's limit. */
export function noteWriteDecision(session: CursorSession, record: WriteDecisionRecord): void {
  const log = session.frameEvents ??= new TurnFrameEvents()
  if (log.decisions.length < MAX_TURN_WRITE_DECISIONS) log.decisions.push(record)
}

/** The turn's terminal update was handled: release its frame events. */
export function endFrameTurn(session: CursorSession): void {
  session.frameEvents?.endTurn()
}
