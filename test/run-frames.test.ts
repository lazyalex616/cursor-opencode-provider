import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { getHostCacheDirOverride, setHostCacheDirOverride } from "../src/context/paths.js"
import { CursorTransportError } from "../src/errors.js"
import { cursorImageSaveTool } from "../src/image-save-tool.js"
import { clearPendingCursorImages } from "../src/image-staging.js"
import { pump, resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { resetToolRequestsListedSeenForTests } from "../src/parallel-step.js"
import { CURSOR_IMAGE_SAVE_TOOL } from "../src/protocol/generate-image.js"
import { resetHeldHistoryImagesForTests, runHistoryImages } from "../src/protocol/sent-history-images.js"
import { parseExecServerMessage, toolsToDescriptors } from "../src/protocol/tools.js"
import { AttemptReplaySafety } from "../src/replay-safety.js"
import {
  MAX_FRAME_EVENT_ID_LENGTH,
  MAX_TURN_FRAME_EVENTS,
  MAX_WRITE_STEP_VALUES,
  claimSharedRead,
  decodeServerFrame,
  discardUnreadFrames,
  endFrameTurn,
  heldControlFrame,
  holdForPump,
  fitsHeldQueue,
  noteServerFrame,
  queuedExecAbortId,
  readSessionFrame,
  readSessionFrameUntil,
  readWriteStep,
  requeueAhead,
  returnFrame,
  sharedFrameRead,
  takeHeldFrames,
  writeStepKind,
} from "../src/run-frames.js"
import { sessionManager, type Frame } from "../src/session.js"
import { recordFrameArrivalForTests } from "../src/transport/connect.js"
import { sessionFixture } from "./session-fixture.js"

// Hand-built protobuf bytes: nothing here goes through the provider's schema.
function varint(value: number | bigint): number[] {
  let n = BigInt(value)
  const out: number[] = []
  do {
    let byte = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) byte |= 0x80
    out.push(byte)
  } while (n > 0n)
  return out
}
const ld = (field: number, bytes: number[]) => [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes]
const utf8 = (text: string) => [...Buffer.from(text, "utf8")]
/** `WriteArgs.part_of_another_tool_call` (#1001, varint): key bytes c8 3e. */
const STEP_KEY = [0xc8, 0x3e]
const step = (value: number | bigint) => [...STEP_KEY, ...varint(value)]
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x07]

function writeFrame(steps: number[][], file = "/elsewhere/assets/late.png", bytes = PNG): Frame {
  const writeArgs = [...ld(1, utf8(file)), ...ld(5, bytes), ...steps.flat()]
  const exec = [0x08, 0x01, ...ld(3, writeArgs)]
  return { flags: 0, payload: Uint8Array.from(ld(2, exec)) }
}
const textFrame = (text: string): Frame => ({ flags: 0, payload: Uint8Array.from(ld(1, ld(1, ld(1, utf8(text))))) })
const shellFrame = (): Frame => ({ flags: 0, payload: Uint8Array.from(ld(2, [0x08, 0x02, ...ld(2, ld(1, utf8("ls")))])) })

describe("WriteArgs part_of_another_tool_call from raw bytes", () => {
  it("uses the c8 3e key for field 1001", () => {
    expect(varint((1001 << 3) | 0)).toEqual(STEP_KEY)
  })

  it("keeps absence, zero, known, unknown, repeated and conflicting values apart", () => {
    const evidence = (steps: number[][]) => readWriteStep(writeFrame(steps).payload)
    expect(evidence([])).toEqual({ state: "absent" })
    expect(evidence([step(0)])).toEqual({ state: "value", value: 0n, repeated: false })
    expect(writeStepKind(evidence([step(0)])!)).toBe("unspecified")
    expect(writeStepKind(evidence([])!)).toBe("absent")
    expect(writeStepKind(evidence([step(1)])!)).toBe("generate-image")
    expect(writeStepKind(evidence([step(2)])!)).toBe("edit")
    expect(evidence([step(7)])).toEqual({ state: "value", value: 7n, repeated: false })
    expect(writeStepKind(evidence([step(7)])!)).toBe("unknown")
    expect(evidence([step(300)])).toEqual({ state: "value", value: 300n, repeated: false })
    expect(evidence([step(1), step(1)])).toEqual({ state: "value", value: 1n, repeated: true })
    expect(evidence([step(1), step(2)])).toEqual({ state: "contradictory", values: [1n, 2n], count: 2 })
    expect(writeStepKind(evidence([step(1), step(2)])!)).toBe("contradictory")
  })

  it("keeps a bounded sample of many conflicting values with their count", () => {
    const steps = Array.from({ length: 40 }, (_, index) => step(index % 20))
    expect(readWriteStep(writeFrame(steps).payload)).toEqual({
      state: "contradictory", values: [0n, 1n, 2n, 3n, 4n, 5n, 6n, 7n].slice(0, MAX_WRITE_STEP_VALUES), count: 40,
    })
  })

  it("rejects a wrong wire type and ignores exec frames that are not writes", () => {
    const fixed64 = [0xc9, 0x3e, 1, 0, 0, 0, 0, 0, 0, 0]
    expect(readWriteStep(writeFrame([fixed64]).payload)).toEqual({ state: "unreadable" })
    expect(readWriteStep(shellFrame().payload)).toBeUndefined()
    expect(readWriteStep(textFrame("hi").payload)).toBeUndefined()
  })

  it("calls a write the schema decodes but the strict walk cannot read unreadable, never absent", () => {
    // Field 9 as an empty group: protobuf decoding skips it, the strict walk refuses groups.
    const group = [(9 << 3) | 3, (9 << 3) | 4]
    const decoded = decodeServerFrame(writeFrame([group]))
    expect(decoded.kind).toBe("message")
    if (decoded.kind !== "message") return
    expect(decoded.message.execServerMessage?.write_args).toBeDefined()
    expect(decoded.message.writeStep).toEqual({ state: "unreadable" })
    expect(readWriteStep(Uint8Array.of(0x4b))).toEqual({ state: "unreadable" })
  })

  it("is declared in the schema with presence, kept out of tool input, and the raw bytes stay the authority", () => {
    const args = (steps: number[][]) => {
      const decoded = decodeServerFrame(writeFrame(steps))
      if (decoded.kind !== "message") throw new Error("not a message")
      return { decoded: decoded.message, writeArgs: decoded.message.execServerMessage!.write_args as Record<string, unknown> }
    }
    expect(args([step(0)]).writeArgs.part_of_another_tool_call).toBe(0)
    expect(args([step(2)]).writeArgs.part_of_another_tool_call).toBe(2)
    expect("part_of_another_tool_call" in args([]).writeArgs).toBe(false)
    expect(args([]).decoded.writeStep).toEqual({ state: "absent" })
    // Protobuf keeps the last of two values; the raw evidence keeps both.
    const conflicting = args([step(1), step(2)])
    expect(conflicting.writeArgs.part_of_another_tool_call).toBe(2)
    expect(conflicting.decoded.writeStep).toEqual({ state: "contradictory", values: [1n, 2n], count: 2 })

    const text = [...ld(1, utf8("/work/edited.txt")), ...ld(2, utf8("edited\n")), ...step(2)]
    const decoded = decodeServerFrame({ flags: 0, payload: Uint8Array.from(ld(2, [0x08, 0x03, ...ld(3, text)])) })
    if (decoded.kind !== "message") throw new Error("not a message")
    const parsed = parseExecServerMessage(decoded.message.execServerMessage!)!
    expect(parsed.toolName).toBe("write")
    expect(parsed.args.content).toBe("edited\n")
    expect(JSON.stringify(parsed.args)).not.toContain("part_of_another")
    expect(JSON.stringify(parsed.args)).not.toContain("partOfAnother")
  })
})

type Deferred = { resolve: (value: IteratorResult<Frame>) => void; reject: (error: Error) => void }

function iteratorWithReads() {
  const reads: Deferred[] = []
  const frames: AsyncIterator<Frame> = {
    next: () => new Promise<IteratorResult<Frame>>((resolve, reject) => { reads.push({ resolve, reject }) }),
  }
  return { frames, reads }
}

function streamSession() {
  const { frames, reads } = iteratorWithReads()
  const session = sessionFixture({
    sessionId: "run-frames-test", conversationId: "run-frames-conversation",
    stream: {
      write() {}, end() {}, destroy() {}, isClosed: () => false, onTerminal: () => () => {},
      frames: () => ({ [Symbol.asyncIterator]: () => frames }),
    },
    frames, pending: new Map(), displayToolCalls: new Map(), nextBridgedExecId: 900_000, blobs: new Map(),
    toolDescriptors: [], requestContext: {}, allowTools: true, pumpActive: false, heartbeat: null,
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
  })
  return { session, reads }
}

/** Let every queued reaction run, so a reader that lost its read has read again. */
const settleReactions = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("each frame has exactly one owner", () => {
  it("bounds held wire bytes and releases the budget when queued work is removed", () => {
    const { session } = streamSession()
    const frame = { flags: 0, payload: new Uint8Array(20) }
    expect(fitsHeldQueue(session, frame, 19)).toBe(false)
    expect(fitsHeldQueue(session, frame, 20)).toBe(true)
    holdForPump(session, frame)
    expect(fitsHeldQueue(session, frame, 39)).toBe(false)
    expect(fitsHeldQueue(session, frame, 40)).toBe(true)
    takeHeldFrames(session, () => true)
    expect(fitsHeldQueue(session, frame, 20)).toBe(true)
  })

  it("gives a frame to one of two concurrent readers and reads the next frame for the other", async () => {
    const { session, reads } = streamSession()
    const [a, b] = ["a", "b"].map(textFrame)
    const first = readSessionFrame(session)
    const second = readSessionFrame(session)
    expect(reads).toHaveLength(1)
    reads[0]!.resolve({ done: false, value: a! })
    expect(await first).toEqual({ done: false, value: a })
    await settleReactions()
    expect(reads).toHaveLength(2)
    reads[1]!.resolve({ done: false, value: b! })
    expect(await second).toEqual({ done: false, value: b })
    expect(session.pendingFrameRead).toBeUndefined()
  })

  it("does not hand a frame the held reader claimed to a pump that waited on the same read", async () => {
    const { session, reads } = streamSession()
    const [a, b] = ["a", "b"].map(textFrame)
    const held = sharedFrameRead(session)
    const pumped = readSessionFrame(session)
    reads[0]!.resolve({ done: false, value: a! })
    expect(await held).toEqual({ done: false, value: a })
    expect(claimSharedRead(session, held)).toBe(true)
    await settleReactions()
    expect(reads).toHaveLength(2)
    reads[1]!.resolve({ done: false, value: b! })
    expect(await pumped).toEqual({ done: false, value: b })
  })

  const lateOutcomes: Array<[string, (read: Deferred) => void]> = [
    ["frame", (read) => read.resolve({ done: false, value: textFrame("old") })],
    ["rejection", (read) => read.reject(new Error("old stream reset"))],
    ["end", (read) => read.resolve({ done: true, value: undefined })],
  ]
  for (const [name, settle] of lateOutcomes) {
    for (const discard of [true, false]) {
      it(`drops a late ${name} from a replaced stream${discard ? " after discarding its reads" : ""} and reads the new one once`, async () => {
        const { session, reads } = streamSession()
        const reading = readSessionFrame(session)
        const replacement = iteratorWithReads()
        session.frames = replacement.frames
        if (discard) discardUnreadFrames(session)
        settle(reads[0]!)
        await settleReactions()
        expect(replacement.reads).toHaveLength(1)
        const fresh = textFrame("new")
        replacement.reads[0]!.resolve({ done: false, value: fresh })
        expect(await reading).toEqual({ done: false, value: fresh })
        expect(reads).toHaveLength(1)
        expect(session.pendingFrameRead).toBeUndefined()
        expect(session.pushbackFrame).toBeUndefined()
        expect(session.heldFrames ?? []).toEqual([])
      })
    }
  }

  it("throws the close error to a reader whose read a local close discarded, never a frame or an end", async () => {
    for (const late of [{ done: false as const, value: textFrame("late") }, { done: true as const, value: undefined }]) {
      const { session, reads } = streamSession()
      const reading = readSessionFrame(session)
      session.closed = true
      session.closeError = new CursorTransportError("closed for the test", { transient: false, replaySafe: false })
      discardUnreadFrames(session)
      reads[0]!.resolve(late)
      await expect(reading).rejects.toBe(session.closeError)
      expect(reads).toHaveLength(1)
    }
    const { session, reads } = streamSession()
    const reading = readSessionFrame(session)
    session.closed = true
    discardUnreadFrames(session)
    reads[0]!.resolve({ done: true, value: undefined })
    await expect(reading).rejects.toThrow("Cursor Run closed locally while a frame read was pending")
  })

  it("leaves the read of a reader stopped by a failed deadline for the next reader", async () => {
    const { session, reads } = streamSession()
    let fail!: (error: Error) => void
    const deadline = new Promise<never>((_, reject) => { fail = reject })
    const waiting = readSessionFrameUntil(session, deadline)
    fail(new Error("semantic idle"))
    await expect(waiting).rejects.toThrow("semantic idle")
    const frame = textFrame("after the deadline")
    const next = readSessionFrame(session)
    expect(reads).toHaveLength(1)
    reads[0]!.resolve({ done: false, value: frame })
    expect(await next).toEqual({ done: false, value: frame })
  })
})

describe("queued exec aborts", () => {
  const abortPayload = (id: number) => Uint8Array.from(ld(5, ld(1, [0x08, id])))
  function counted(flags: number, payload: Uint8Array) {
    const reads = { count: 0 }
    const frame = { flags, get payload() { reads.count += 1; return payload } } as Frame
    return { frame, reads }
  }

  it("decides each queued frame once and never decodes one that cannot be an abort", () => {
    const abort = counted(0, abortPayload(2))
    expect(queuedExecAbortId(abort.frame)).toBe(2)
    const afterFirst = abort.reads.count
    expect(queuedExecAbortId(abort.frame)).toBe(2)
    expect(abort.reads.count).toBe(afterFirst)

    const text = counted(0, textFrame("x").payload)
    expect(queuedExecAbortId(text.frame)).toBeUndefined()
    expect(text.reads.count).toBe(1)
    expect(queuedExecAbortId(text.frame)).toBeUndefined()
    expect(text.reads.count).toBe(1)

    const gzipped = counted(1, gzipSync(abortPayload(3)))
    expect(queuedExecAbortId(gzipped.frame)).toBe(3)
    const afterGzip = gzipped.reads.count
    expect(queuedExecAbortId(gzipped.frame)).toBe(3)
    expect(gzipped.reads.count).toBe(afterGzip)

    const mixed = Uint8Array.from([...abortPayload(4), ...ld(1, ld(1, ld(1, utf8("t"))))])
    expect(queuedExecAbortId({ flags: 0, payload: mixed })).toBeUndefined()
  })

  it("recognizes an abort with validated timing in either order, held or queued", () => {
    const timing = ld(8, [0x38, 1])
    const abort = abortPayload(7)
    for (const wire of [[...timing, ...abort], [...abort, ...timing]]) {
      for (const flags of [0, 1]) {
        const raw = Uint8Array.from(wire)
        const frame = { flags, payload: flags ? gzipSync(raw) : raw }
        expect(queuedExecAbortId(frame)).toBe(7)
        expect(heldControlFrame(decodeServerFrame(frame))).toEqual({ kind: "exec-control", control: { abort: { id: 7 } } })
      }
    }
    for (const extra of [ld(8, [0x38, 2]), [...timing, ...timing], [...timing, ...ld(1, [])]]) {
      const frame = { flags: 0, payload: Uint8Array.from([...abort, ...extra]) }
      expect(queuedExecAbortId(frame)).toBeUndefined()
      expect(heldControlFrame(decodeServerFrame(frame))).toBeUndefined()
    }
  })

  it("takes the held reader's own decision without reading the frame", () => {
    const { session } = streamSession()
    const hinted = counted(0, abortPayload(5))
    holdForPump(session, hinted.frame, 7)
    const plain = counted(0, abortPayload(6))
    holdForPump(session, plain.frame, null)
    expect(queuedExecAbortId(hinted.frame)).toBe(7)
    expect(queuedExecAbortId(plain.frame)).toBeUndefined()
    expect(hinted.reads.count + plain.reads.count).toBe(0)
  })

  it("reuses the held frame decode on dispatch without rereading compressed bytes", () => {
    const { frame, reads } = counted(1, gzipSync(textFrame("reply").payload))
    const { session } = streamSession()
    const held = decodeServerFrame(frame)
    expect(held.kind).toBe("message")
    holdForPump(session, frame, null)
    const count = reads.count
    expect(decodeServerFrame(session.heldFrames![0]!)).toBe(held)
    expect(reads.count).toBe(count)
  })
})

describe("shared frame reading", () => {
  it("hands one iterator read to whichever reader claims it, and calls next once", async () => {
    const { session, reads } = streamSession()
    const frame = textFrame("a")
    const held = sharedFrameRead(session)
    const pumped = readSessionFrame(session)
    expect(reads).toHaveLength(1)
    reads[0]!.resolve({ done: false, value: frame })
    expect(await pumped).toEqual({ done: false, value: frame })
    await held
    expect(claimSharedRead(session, held)).toBe(false)
    expect(session.pendingFrameRead).toBeUndefined()
  })

  it("keeps a timed-out read for the next reader instead of reading again", async () => {
    const { session, reads } = streamSession()
    expect(await readSessionFrame(session, 5)).toEqual({ done: true, timedOut: true })
    expect(session.pendingFrameRead).toBeDefined()
    const next = readSessionFrame(session)
    expect(reads).toHaveLength(1)
    const frame = textFrame("late")
    reads[0]!.resolve({ done: false, value: frame })
    expect(await next).toEqual({ done: false, value: frame })
    expect(session.pendingFrameRead).toBeUndefined()
  })

  it("surfaces a failed read once, then reads again", async () => {
    const { session, reads } = streamSession()
    const failing = readSessionFrame(session)
    reads[0]!.reject(new Error("stream reset"))
    await expect(failing).rejects.toThrow("stream reset")
    expect(session.pendingFrameRead).toBeUndefined()
    void readSessionFrame(session)
    expect(reads).toHaveLength(2)
  })

  it("returns a handed-back end of stream before reading the iterator", async () => {
    const { session, reads } = streamSession()
    returnFrame(session, { done: true, value: undefined })
    expect(await readSessionFrame(session)).toEqual({ done: true, value: undefined })
    expect(reads).toHaveLength(0)
  })

  it("replays released frames ahead of the pushback slot and the held queue, in order", async () => {
    const { session, reads } = streamSession()
    const [h1, h2, p, r1, r2] = ["h1", "h2", "p", "r1", "r2"].map(textFrame)
    session.heldFrames = [h1!, h2!]
    returnFrame(session, { done: false, value: p! })
    requeueAhead(session, [r1!, r2!])
    const order: Frame[] = []
    for (let i = 0; i < 5; i++) order.push((await readSessionFrame(session)).value as Frame)
    expect(order).toEqual([r1, r2, p, h1, h2])
    expect(reads).toHaveLength(0)
  })

  it("takes held frames in order and lets each decision see the previous one's effect", () => {
    const { session } = streamSession()
    const [a1, x, a2] = ["a1", "x", "a2"].map(textFrame)
    session.heldFrames = [a1!, x!, a2!]
    const applied: Frame[] = []
    takeHeldFrames(session, (frame) => {
      if (frame === x) return false
      applied.push(frame)
      return applied.length <= 2
    })
    expect(applied).toEqual([a1, a2])
    expect(session.heldFrames).toEqual([x])
  })
})

describe("per-turn frame events", () => {
  it("records a frame once, in take order with its transport arrival, and keeps no content", () => {
    const { session } = streamSession()
    const text = textFrame("private text 9f2c")
    const write = writeFrame([step(1)], "/elsewhere/assets/secret-name.png")
    const textArrival = recordFrameArrivalForTests(text)
    const writeArrival = recordFrameArrivalForTests(write)
    noteServerFrame(session, decodeServerFrame(write))
    noteServerFrame(session, decodeServerFrame(text))
    noteServerFrame(session, decodeServerFrame(write))
    expect(session.frameEvents!.events).toEqual([
      { seq: 1, arrival: writeArrival, turn: 1, attempt: "run-frames-test", channel: "exec.write", execId: 1, state: "step:generate-image:1" },
      { seq: 2, arrival: textArrival, turn: 1, attempt: "run-frames-test", channel: "interaction.text_delta" },
    ])
    const serialized = JSON.stringify(session.frameEvents!.events)
    expect(serialized).not.toContain("private text")
    expect(serialized).not.toContain("secret-name")
  })

  it("keeps every recorded string bounded however long Cursor's ids or field lists are", () => {
    const { session } = streamSession()
    const started = (callId: string): Frame => ({ flags: 0, payload: Uint8Array.from(ld(1, ld(2, ld(1, utf8(callId))))) })
    const long1 = "call-" + "a".repeat(100_000)
    const long2 = "call-" + "a".repeat(99_999) + "b"
    noteServerFrame(session, decodeServerFrame(started(long1)))
    noteServerFrame(session, decodeServerFrame(started(long2)))
    noteServerFrame(session, decodeServerFrame(started("short-id")))
    const many: Frame = { flags: 0, payload: Uint8Array.from(Array.from({ length: 40 }, (_, index) => [...varint(((index + 20) << 3) | 0), 1]).flat()) }
    noteServerFrame(session, decodeServerFrame(many))
    const conflicting = writeFrame(Array.from({ length: 4_000 }, (_, index) => step(index)))
    noteServerFrame(session, decodeServerFrame(conflicting))
    const [first, second, short, multiple, write] = session.frameEvents!.events
    expect(first!.callId!.length).toBeLessThanOrEqual(MAX_FRAME_EVENT_ID_LENGTH)
    expect(second!.callId!.length).toBeLessThanOrEqual(MAX_FRAME_EVENT_ID_LENGTH)
    expect(first!.callId).not.toBe(second!.callId)
    expect(first!.callId!.startsWith("call-aaaa")).toBe(true)
    expect(short!.callId).toBe("short-id")
    expect(multiple!.channel).toBe("multiple:20,21,22,23,24,25,26,27,+32")
    expect(write!.state).toBe("step:contradictory:0,1,2,3,4,5,6,7:count=4000")
    expect(JSON.stringify(session.frameEvents!.events).length).toBeLessThan(2_000)
  })

  it("refuses automatic replay past the limit, keeps pending execs and releases at turn end", () => {
    const { session } = streamSession()
    const owed = { state: "pending" }
    ;(session.pending as Map<number, unknown>).set(4, owed)
    const marks: string[] = []
    const attempt = { markBarrier: (reason: string) => { marks.push(reason) } }
    const frames = Array.from({ length: MAX_TURN_FRAME_EVENTS + 2 }, (_, index) => textFrame(`t${index}`))
    for (const frame of frames) noteServerFrame(session, decodeServerFrame(frame), attempt)

    const log = session.frameEvents!
    expect(log.events).toHaveLength(MAX_TURN_FRAME_EVENTS)
    expect(log.overflowed).toBe(true)
    expect(log.dropped).toBe(2)
    expect(marks).toEqual(["frame-event-overflow"])
    expect(session.replaySafety).toEqual({ statefulBarrier: "frame-event-overflow", historyRebaseUnsafe: true })
    expect(session.pending.get(4)).toBe(owed as never)
    const failure = new AttemptReplaySafety(session.sessionId, session.replaySafety)
      .applyTo(new CursorTransportError("dropped", { transient: true, replaySafe: true }))
    expect(failure.replaySafe).toBe(false)

    endFrameTurn(session)
    expect(log.events).toEqual([])
    expect(log.overflowed).toBe(false)
    expect(log.turn).toBe(2)
    noteServerFrame(session, decodeServerFrame(frames[0]!))
    expect(log.events).toEqual([])
  })
})

describe("the pump reads through the shared module", () => {
  const dirs: string[] = []
  let previousCache: string | undefined
  afterEach(async () => {
    await settleRunSavesForTests()
    sessionManager.dispose()
    clearPendingCursorImages()
    resetToolRequestsListedSeenForTests()
    resetTurnStateForTests()
    resetHeldHistoryImagesForTests()
    setHostCacheDirOverride(previousCache)
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it("records a write's step evidence while the observable step stays the image save", async () => {
    previousCache = getHostCacheDirOverride()
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-run-frames-cache-"))
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-run-frames-ws-"))
    dirs.push(cache, workspace)
    setHostCacheDirOverride(cache)
    const queue: Frame[] = [textFrame("Drawing."), writeFrame([step(1)])]
    const iterator: AsyncIterator<Frame> = {
      next: async () => {
        const value = queue.shift()
        return value ? { done: false, value } : { done: true, value: undefined }
      },
    }
    const tools = [{ name: CURSOR_IMAGE_SAVE_TOOL, description: cursorImageSaveTool.description }]
    const session = sessionFixture({
      sessionId: "run-frames-pump", conversationId: "run-frames-conversation", openCodeSessionId: "ses_run_frames",
      stream: {
        write() {}, end() {}, destroy() {}, isClosed: () => false,
        onTerminal: () => () => {},
        frames: () => ({ [Symbol.asyncIterator]: () => iterator }),
      },
      frames: iterator, pending: new Map(), displayToolCalls: new Map(),
      nextBridgedExecId: 900_000, blobs: new Map(), toolCatalog: tools,
      toolDescriptors: toolsToDescriptors(tools, "opencode"),
      requestContext: { env: { workspace_paths: [workspace] } },
      allowTools: true, pumpActive: false, heartbeat: null, historyImages: runHistoryImages(),
      usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    })
    const parts: LanguageModelV3StreamPart[] = []
    const controller = {
      desiredSize: 1, close() {},
      enqueue(part: LanguageModelV3StreamPart) { parts.push(part) },
      error(error: unknown) { throw error },
    } as ReadableStreamDefaultController<LanguageModelV3StreamPart>
    await pump(session, controller, { textId: "text", reasoningId: "reasoning" })

    expect(parts.filter((part) => part.type === "tool-call").map((part) => part.type === "tool-call" && part.toolName))
      .toEqual([CURSOR_IMAGE_SAVE_TOOL])
    expect(session.frameEvents!.events.map(({ channel, execId, state }) => ({ channel, execId, state }))).toEqual([
      { channel: "interaction.text_delta", execId: undefined, state: undefined },
      { channel: "exec.write", execId: 1, state: "step:generate-image:1" },
    ])
  })
})
