import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { PluginContext, ToolExecutionContext } from "../src/opencode2/types.js"
import { watchVideo, watchVideoDescription, type OpenVideoReader } from "../src/opencode2/watch-video.js"
import { deliverContinuationResults, pump, resetTurnStateForTests } from "../src/language-model.js"
import { parseNativeMedia, VIDEO_UNVERIFIED_NOTICE } from "../src/native-media.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { sessionManager, type CursorSession } from "../src/session.js"
import {
  INJECTION_GRAPH_LIMIT_BYTES, isWatchVideoTool, offerVideoInjection, stageVideo, takeStagedVideo, videoAttachedText,
  videoInjectionBudget, videoOffer, videoResultInHistory, WATCH_VIDEO_TOOL,
} from "../src/video-injection.js"
import { sessionFixture } from "./session-fixture.js"

const box = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length + 8)
  head.write(type, 4, "latin1")
  return Buffer.concat([head, body])
}
const mp4 = Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0isom")), box("moov", Buffer.alloc(16)), box("mdat", Buffer.alloc(16, 7))])
const clip = (path = "/work/clip.mp4", data: Uint8Array = mp4) =>
  ({ data, mimeType: "video/mp4" as const, filename: "clip.mp4", path })
const MB = 1024 * 1024

let seq = 0
function live(writes: Uint8Array[]): CursorSession {
  const id = `video${++seq}`
  return sessionFixture({
    sessionId: id, runId: `run-${id}`, conversationId: `conv-${id}`,
    stream: {
      write(frame: Uint8Array) { writes.push(frame) }, end() {}, destroy() {}, isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    } as any,
    frames: { next: async () => ({ done: true, value: undefined }) } as any,
    pending: new Map(), displayToolCalls: new Map(), nextBridgedExecId: 900_000, blobs: new Map(), toolDescriptors: [],
    requestContext: {}, usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    allowTools: true, pumpActive: false, heartbeat: null,
    videoInput: { limit: 15 * MB, maxSeconds: 180 },
  })
}

/** Deliver the result of one watch call whose clip is staged. */
async function deliver(session: CursorSession, execId = 1, error?: string) {
  const toolCallId = `cursor_${session.sessionId}_${execId}`
  offerVideoInjection(toolCallId, { limit: 15 * MB, maxSeconds: 180, maxBytes: 15 * MB, fps: 2 })
  expect(stageVideo(toolCallId, clip())).toBe(true)
  sessionManager.registerPending(execId, session, "mcp_result", WATCH_VIDEO_TOOL)
  return deliverContinuationResults(session, [{ toolCallId, sessionId: session.sessionId, execId, toolName: WATCH_VIDEO_TOOL,
    output: "attached to this conversation", ...(error ? { error } : {}) }])
}

const decode = (writes: Uint8Array[]) => writes.map(frame => decodeMessage<any>("AgentClientMessage", frame))
const injected = (writes: Uint8Array[]) =>
  decode(writes).map(m => m.conversation_action?.inject_context_action).filter(Boolean)
const videos = (writes: Uint8Array[]) =>
  injected(writes).flatMap(i => i.user_context.user_message.selected_context?.selected_videos ?? [])

afterEach(() => {
  sessionManager.dispose()
  resetTurnStateForTests()
})

describe("video hand-over", () => {
  it("gives a staged clip once, only to an offered call and only within its budget", () => {
    expect(stageVideo("none", clip())).toBe(false)
    offerVideoInjection("a", { limit: 100, maxSeconds: 1, maxBytes: mp4.length - 1 })
    expect(stageVideo("a", clip())).toBe(false)
    expect(takeStagedVideo("a")).toBeUndefined()
    offerVideoInjection("b", { limit: 100, maxSeconds: 1, maxBytes: mp4.length, fps: 3 })
    expect(stageVideo("b", clip())).toBe(true)
    expect(takeStagedVideo("b")).toMatchObject({ filename: "clip.mp4", fps: 3 })
    expect(takeStagedVideo("b")).toBeUndefined()
    for (let i = 0; i < 9; i++) offerVideoInjection(`many-${i}`, { limit: 1, maxSeconds: 1, maxBytes: 1 })
    expect(videoOffer("many-0")).toBeUndefined()
    expect(videoOffer("many-8")).toBeDefined()
    for (let i = 1; i < 9; i++) takeStagedVideo(`many-${i}`)
  })

  it("keeps the conversation graph below its limit", () => {
    expect(videoInjectionBudget(0) * 2.4).toBeLessThanOrEqual(INJECTION_GRAPH_LIMIT_BYTES)
    expect(videoInjectionBudget(INJECTION_GRAPH_LIMIT_BYTES)).toBe(0)
    expect(videoInjectionBudget(INJECTION_GRAPH_LIMIT_BYTES * 2)).toBe(0)
  })

  it("withdraws the attachment claim in host history and leaves other text alone", () => {
    const attached = videoAttachedText('"/work/a \\"b\\".mp4" (original 9 bytes, source range 1 s to 4 s)', "Watch it.")
    expect(attached).toContain("is attached to this conversation")
    const rebuilt = videoResultInHistory(attached)
    expect(rebuilt).toStartWith('["/work/a \\"b\\".mp4" (original 9 bytes, source range 1 s to 4 s) was attached here earlier')
    expect(rebuilt).not.toContain("is attached to this conversation")
    expect(rebuilt).toContain("Call cursor_watch_video again")
    expect(videoResultInHistory(rebuilt)).toBe(rebuilt)
    for (const other of ["", "A red square.\n\n[gemini-4-neon watched a.mp4]", `quoted: ${attached}`]) expect(videoResultInHistory(other)).toBe(other)
  })

  it("reads the duration limit from the options and states it in the tool description", () => {
    expect(parseNativeMedia({ videoInjectSeconds: 60 })?.videoInjectSeconds).toBe(60)
    expect(parseNativeMedia({ videoInjectSeconds: 0 })?.videoInjectSeconds).toBe(0)
    for (const bad of [-1, "60", NaN]) expect(parseNativeMedia({ videoInjectSeconds: bad })?.videoInjectSeconds).toBeUndefined()
    expect(watchVideoDescription(60)).toContain("at most 60 seconds")
    expect(watchVideoDescription(0)).not.toContain("attached to this conversation")
    for (const n of [0, 60]) expect(isWatchVideoTool(WATCH_VIDEO_TOOL, watchVideoDescription(n))).toBe(true)
  })
})

describe("attaching to the running conversation", () => {
  it("sends the original bytes before the tool result", async () => {
    const writes: Uint8Array[] = []
    const session = live(writes)
    expect(await deliver(session)).toBe(session)
    const [video] = videos(writes)
    expect(Buffer.from(video.data)).toEqual(mp4)
    expect(video).toMatchObject({ mime_type: "video/mp4", filename: "clip.mp4", fps: 2 })
    const [action] = injected(writes)
    expect(action.expected_run_id).toBe(session.runId)
    expect(action.user_context.user_message.text).toContain("/work/clip.mp4")
    const all = decode(writes)
    expect(all.findIndex(m => m.conversation_action)).toBeLessThan(all.findIndex(m => m.exec_client_message?.mcp_result))
    expect(session.videoGraphBytes).toBe(Math.ceil(mp4.length * 2.4))
  })

  it("sends no clip with a failed call", async () => {
    const writes: Uint8Array[] = []
    await deliver(live(writes), 1, "denied")
    expect(videos(writes)).toEqual([])
  })

  it("says the clip was not seen when the write fails or the conversation is full", async () => {
    for (const mode of ["write", "full"]) {
      const writes: Uint8Array[] = []
      const session = live(writes)
      if (mode === "full") session.videoGraphBytes = INJECTION_GRAPH_LIMIT_BYTES
      else session.stream.write = (frame: Uint8Array) => {
        if (videos([frame]).length) throw new Error("write failed")
        writes.push(frame)
        return true
      }
      await deliver(session)
      expect(videos(writes)).toEqual([])
      expect(session.videoInjections?.size ?? 0).toBe(0)
      const sent = JSON.stringify(decode(writes))
      expect(sent).toContain("did NOT reach this conversation")
      expect(sent).toContain(mode === "full" ? "already holds too much video" : "sending it failed")
    }
  })

  it.each(["rejected", "cancelled", "queued_for_next_turn", "delivered"])("handles the %s state", async state => {
    const writes: Uint8Array[] = []
    const session = live(writes)
    await deliver(session)
    const id = injected(writes)[0].injection_id
    const before = writes.length
    const frame = (message: Record<string, unknown>) => ({ flags: 0, payload: encodeMessage("AgentServerMessage", message) })
    const frames = [
      frame({ interaction_update: { context_injection_state: { injection_id: id, state: { [state]: {} } } } }),
      frame({ conversation_checkpoint_update: Uint8Array.from([0x0a, 0x00]) }),
      frame({ interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } } }),
    ]
    session.frames = { next: async () => frames.length ? { done: false, value: frames.shift()! } : { done: true, value: undefined } } as any
    let text = ""
    const controller = { enqueue(p: any) { if (p.type === "text-delta") text += p.delta }, error(e: Error) { throw e } }
    await pump(session, controller as any, { textId: "t", reasoningId: "r" } as any)
    const notes = injected(writes.slice(before)).map(i => i.user_context.user_message.text).join("\n")
    if (state === "delivered") {
      expect(notes).toBe("")
      // The checkpoint above does not contain the clip.
      expect(text).toContain(VIDEO_UNVERIFIED_NOTICE)
    } else {
      expect(notes).toContain(`Cursor reported ${state}`)
      expect(notes).toContain("You have not seen it")
      expect(text).not.toContain(VIDEO_UNVERIFIED_NOTICE)
    }
  })
})

describe("cursor_watch_video on a model with video input", () => {
  async function run(input: Record<string, unknown>, offer: { maxSeconds?: number; maxBytes?: number } | undefined) {
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "video-injection-")))
    try {
      fs.writeFileSync(path.join(directory, "clip.webm"), mp4)
      const id = `call-${++seq}`
      const opened: unknown[] = []
      const host = { session: { get: async () => ({ id: "one", location: { directory } }) },
        permission: { assert: async () => {} } } as unknown as PluginContext
      const context = { sessionID: "one", messageID: "m", agent: "build", id, signal: new AbortController().signal,
        progress: async () => {} } as ToolExecutionContext
      const open: OpenVideoReader = async model => {
        opened.push(model)
        return { id: "gemini-4-neon", limit: 15 * MB, release: () => {}, call: {}, language: { doStream: async () => ({
          stream: new ReadableStream({ start(c) { c.enqueue({ type: "text-delta", id: "t", delta: "Seen." }); c.close() } }) }) } }
      }
      if (offer) offerVideoInjection(id, { limit: 15 * MB, maxSeconds: 180, maxBytes: 15 * MB, ...offer })
      // An unreadable container needs `end` only to know the length; the file itself is a stub.
      const result = await watchVideo({ path: "clip.webm", question: "?", ...input }, host, context, open)
      return { result, opened, staged: takeStagedVideo(id) }
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  }

  it("uses a separate request without an offer, with an explicit model, or when the length is unknown", async () => {
    for (const [input, offer] of [[{}, undefined], [{ model: "gemini-4-neon" }, {}], [{}, {}]] as const) {
      const { result, opened, staged } = await run(input, offer)
      expect(result.output).toMatchObject({ answer: "Seen." })
      expect(opened).toHaveLength(1)
      expect(staged).toBeUndefined()
    }
    expect((await run({}, {})).result.content).toContain("the length could not be measured")
  })
})
