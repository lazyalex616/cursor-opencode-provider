import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { offerVideoInjection, takeStagedVideo } from "../src/video-injection.js"
import { isMp4, parseNativeMedia, VIDEO_UNVERIFIED_NOTICE } from "../src/native-media.js"
import { conversationBlobCount, setConversationBlob } from "../src/protocol/blob-store.js"
import { getCheckpoint, setCheckpoint } from "../src/protocol/checkpoint.js"
import { forgetConversation } from "../src/protocol/conversation-bind.js"
import type { PluginContext, ToolDefinition, ToolExecutionContext } from "../src/opencode2/types.js"
import { isWatchVideoTool, pickVideoReader, registerWatchVideoTool, watchVideo, WATCH_VIDEO_DESCRIPTION, WATCH_VIDEO_TOOL,
  watchVideoDescription,
  type OpenVideoReader } from "../src/opencode2/watch-video.js"

const box = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length + 8)
  head.write(type, 4, "latin1")
  return Buffer.concat([head, body])
}
const mp4 = Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0isom")), box("moov", Buffer.alloc(16)), box("mdat", Buffer.alloc(16, 7))])
const hasFfmpeg = ["ffmpeg", "ffprobe"].every(tool => spawnSync(tool, ["-version"], { windowsHide: true }).status === 0)

async function fixture(run: (f: ReturnType<typeof setup>) => Promise<void>) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "watch-video-")))
  try { await run(setup(root)) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}

function setup(root: string) {
  const directory = path.join(root, "work")
  fs.mkdirSync(directory)
  const controller = new AbortController()
  const context: ToolExecutionContext = { sessionID: "one", messageID: "caller", agent: "build", id: "call",
    signal: controller.signal, progress: async () => {} }
  const asked: { action: string; resources: readonly string[] }[] = []
  const calls: any[] = []
  const opened: (string | undefined)[] = []
  const state = { reply: "A red square.", deny: false, fail: false, released: 0, limit: 15 * 1024 * 1024,
    finish: "stop" as string | undefined }
  const host = {
    session: { get: async () => ({ id: "one", location: { directory } }) },
    permission: { assert: async (input: any) => {
      if (state.deny) throw new Error("denied")
      asked.push({ action: input.action, resources: input.resources })
      expect(input.source).toEqual({ type: "tool", messageID: "caller", id: "call" })
    } },
  } as unknown as PluginContext
  const open: OpenVideoReader = async model => {
    opened.push(model)
    return { id: "gemini-4-neon-1m", limit: state.limit, release: () => { state.released++ }, call: { headers: { "x-opencode-directory": "d" } }, language: {
      doStream: async options => {
        calls.push(options)
        if (state.fail) throw new Error("run failed")
        return { stream: new ReadableStream({ start(c) {
          c.enqueue({ type: "text-delta", id: "t", delta: state.reply })
          if (state.finish) c.enqueue({ type: "finish", finishReason: { unified: state.finish as "stop", raw: undefined }, usage: {
            inputTokens: { total: 9, noCache: 9, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } } })
          c.close()
        } }) }
      },
    } }
  }
  const watch = (input: unknown) => watchVideo(input, host, context, open)
  return { root, directory, controller, asked, calls, opened, state, watch, host, open, context }
}

describe("cursor_watch_video", () => {
  it("sends the original bytes once, without the caller's session, after a read check", () => fixture(async f => {
    fs.writeFileSync(path.join(f.directory, "clip.mp4"), mp4)
    const result = await f.watch({ path: "clip.mp4", question: "What is it?" })
    expect(f.asked).toEqual([{ action: "read", resources: ["clip.mp4"] }])
    expect(f.calls).toHaveLength(1)
    const [file, text] = f.calls[0].prompt[0].content
    expect(file).toMatchObject({ type: "file", mediaType: "video/mp4", filename: "clip.mp4" })
    expect(Buffer.from(file.data)).toEqual(mp4)
    expect(text.text).toStartWith("What is it?")
    expect(f.calls[0].headers).toEqual({ "x-opencode-directory": "d" })
    expect(result.output).toEqual({ answer: "A red square.", model: "gemini-4-neon-1m", bytes: mp4.length, converted: false, start: 0, verified: true, complete: true })
    expect(result.content).toStartWith("A red square.")
  }))

  it("prevents model changes and conversion even if strict tool parameters are forged", () => fixture(async f => {
    const tools: ToolDefinition[] = []
    const ctx = { ...f.host, model: {} } as PluginContext
    registerWatchVideoTool({ add: t => { tools.push(t) } }, ctx, f.open, 0, true)
    expect(tools).toHaveLength(0)
    registerWatchVideoTool({ add: t => { tools.push(t) } }, ctx, f.open, 180, true)
    const tool = tools[0]!
    expect(tool.input).toMatchObject({ additionalProperties: false })
    expect(Object.keys((tool.input as any).properties)).toEqual(["path", "question"])
    const watch = (extra: object) => tool.execute({ path: "clip.mp4", question: "?", ...extra }, f.context)
    for (const extra of [{}, { model: "gemini-4-neon" }, { path: "clip.mov" }, { start: 0 }, { end: 5 }]) {
      await expect(watch(extra)).rejects.toThrow("Strict native video")
    }
    expect(f.opened).toEqual([])
    expect(f.asked).toEqual([])
  }))

  it.skipIf(!hasFfmpeg)("strict mode stages an unchanged clip and never falls back when it will not fit", () => fixture(async f => {
    const file = path.join(f.directory, "clip.mp4")
    expect(spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=size=64x64:rate=2:duration=1", file],
      { windowsHide: true }).status).toBe(0)
    const bytes = fs.readFileSync(file)
    const watch = () => watchVideo({ path: "clip.mp4", question: "?" }, f.host, f.context, f.open, true)
    const offer = { sessionID: f.context.sessionID, limit: bytes.length, maxBytes: bytes.length, maxSeconds: 10 }
    try {
      offerVideoInjection(f.context.id, { ...offer, sessionID: "other" })
      await expect(watch()).rejects.toThrow("another session")
      offerVideoInjection(f.context.id, offer)
      expect((await watch()).output).toMatchObject({ attached: true, converted: false })
      expect(takeStagedVideo(f.context.id, "other")).toBeUndefined()
      expect(Buffer.from(takeStagedVideo(f.context.id, f.context.sessionID)!.data)).toEqual(bytes)
      for (const limits of [{ limit: 1 }, { maxBytes: 1 }, { maxSeconds: 0.1 }]) {
        offerVideoInjection(f.context.id, { ...offer, ...limits })
        await expect(watch()).rejects.toThrow("Strict native video")
        expect(takeStagedVideo(f.context.id, f.context.sessionID)).toBeUndefined()
      }
      expect(f.opened).toEqual([])
      expect(f.asked.map(a => a.action)).toEqual(["read", "read", "read", "read"])
    } finally { takeStagedVideo(f.context.id, f.context.sessionID) }
  }), 30_000)

  it("marks a cut-off answer as incomplete and unverified", () => fixture(async f => {
    fs.writeFileSync(path.join(f.directory, "clip.mp4"), mp4)
    for (const finish of ["length", "content-filter", "tool-calls", "error", "other", undefined]) {
      f.state.finish = finish
      const result = await f.watch({ path: "clip.mp4", question: "?" })
      expect(result.output).toMatchObject({ answer: "A red square.", complete: false, verified: false })
      expect(result.content).toStartWith("[INCOMPLETE:")
      expect(result.content).toContain(finish ? `finish reason: ${finish}` : "no finish reason")
      expect(result.content).toContain("A red square.")
      expect(result.content).toContain(VIDEO_UNVERIFIED_NOTICE)
    }
    f.state.finish = "length"
    f.state.reply = ""
    await expect(f.watch({ path: "clip.mp4", question: "?" })).rejects.toThrow("no answer for this video (finish reason: length)")
    expect(f.state.released).toBe(7)
  }))

  it("tells the model before anything else that the video is uploaded", () => {
    for (const seconds of [0, 180]) {
      const text = watchVideoDescription(seconds)
      expect(text).toContain("uploaded to Cursor")
      expect(text).toContain("must stay on this computer")
      expect(text.indexOf("uploaded to Cursor")).toBeLessThan(text.indexOf("Use this for any video path"))
    }
  })

  it("asks for an outside directory first and sends nothing when refused", () => fixture(async f => {
    const file = path.join(f.root, "clip.mp4")
    fs.writeFileSync(file, mp4)
    await f.watch({ path: file, question: "?" })
    expect(f.asked.map(a => a.action)).toEqual(["external_directory", "read"])
    f.state.deny = true
    await expect(f.watch({ path: file, question: "?" })).rejects.toThrow("denied")
    expect(f.calls).toHaveLength(1)
    expect(f.opened).toHaveLength(1)
  }))

  it("reports an unconfirmed delivery as unverified", () => fixture(async f => {
    fs.writeFileSync(path.join(f.directory, "clip.mp4"), mp4)
    f.state.reply = "Guess." + VIDEO_UNVERIFIED_NOTICE
    const result = await f.watch({ path: "clip.mp4", question: "?" })
    expect(result.output).toMatchObject({ answer: "Guess.", verified: false })
    expect(result.content).toContain(VIDEO_UNVERIFIED_NOTICE)
    f.state.reply = " "
    await expect(f.watch({ path: "clip.mp4", question: "?" })).rejects.toThrow("no answer")
  }))

  it("releases the clip's conversation after a finished or failed Run", () => fixture(async f => {
    fs.writeFileSync(path.join(f.directory, "clip.mp4"), mp4)
    await f.watch({ path: "clip.mp4", question: "?" })
    expect(f.state.released).toBe(1)
    f.state.fail = true
    await expect(f.watch({ path: "clip.mp4", question: "?" })).rejects.toThrow("run failed")
    expect(f.state.released).toBe(2)
    setConversationBlob("one-off", Uint8Array.of(1), mp4)
    setCheckpoint("one-off", Uint8Array.of(1))
    forgetConversation("one-off")
    expect(conversationBlobCount("one-off")).toBe(0)
    expect(getCheckpoint("one-off")).toBeUndefined()
  }))

  it("rejects other files, playlists, remote paths and bad ranges before any Run", () => fixture(async f => {
    for (const file of ["notes.txt", "list.m3u8", "\\\\server\\share\\a.mp4"].slice(0, process.platform === "win32" ? 3 : 2)) {
      await expect(f.watch({ path: file, question: "?" })).rejects.toThrow("Select a local video file")
    }
    await expect(f.watch({ path: "a.mp4", question: " " })).rejects.toThrow("Supply a video path")
    await expect(f.watch({ path: "a.mp4", question: "?", start: 5, end: 5 })).rejects.toThrow("end must be after start")
    await expect(f.watch({ path: "a.mp4", question: "?", start: -1 })).rejects.toThrow("start must be")
    expect(f.calls).toHaveLength(0)
  }))

  it.skipIf(!hasFfmpeg)("converts MOV and ranges, and never opens a playlist renamed to a video", () => fixture(async f => {
    const file = path.join(f.directory, "clip.mov")
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=4", "-pix_fmt", "yuv420p", file],
      { windowsHide: true })
    expect(made.status).toBe(0)
    const temps = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("cursor-watch-"))
    const result = await f.watch({ path: "clip.mov", question: "?", start: 1, end: 3 })
    expect(result.output).toMatchObject({ converted: true, start: 1 })
    expect(result.content).toContain("add that offset")
    expect(isMp4(f.calls[0].prompt[0].content[0].data)).toBe(true)
    expect(temps()).toEqual([])
    await expect(f.watch({ path: "clip.mov", question: "?", start: 9 })).rejects.toThrow("after the video ends")
    expect(f.state.released).toBe(2)
    f.state.limit = 20_000
    await expect(f.watch({ path: "clip.mov", question: "?" })).rejects.toThrow("Pass start and end")
    f.state.limit = 15 * 1024 * 1024
    fs.writeFileSync(path.join(f.directory, "fake.mov"), `#EXTM3U\n#EXTINF:4,\n${file}\n#EXT-X-ENDLIST\n`)
    await expect(f.watch({ path: "fake.mov", question: "?" })).rejects.toThrow("could not process")
    expect(f.calls).toHaveLength(1)
    expect(temps()).toEqual([])
  }), 30_000)

  it("prefers Neon and refuses a model without native video", () => {
    const options = parseNativeMedia(undefined)!
    const entry = (id: string, modelID = id, providerID = "cursor") => ({ id, modelID, providerID })
    const list = [entry("claude-opus-5-6-1m", "claude-opus-5-6"), entry("gemini-3.8-flash"), entry("gemini-4-neon", "gemini-4-neon", "other"),
      entry("gemini-4-neon-1m", "gemini-4-neon")]
    expect(pickVideoReader(list, options)).toBe(list[3]!)
    expect(pickVideoReader(list.slice(0, 2), options)).toBe(list[1]!)
    expect(pickVideoReader(list, options, "cursor/gemini-3.8-flash")).toBe(list[1]!)
    expect(() => pickVideoReader(list, options, "claude-opus-5-6-1m")).toThrow("Available: gemini-3.8-flash, gemini-4-neon-1m")
    expect(() => pickVideoReader(list, { ...options, videoModels: [] })).toThrow("No Grok Build model")
  })

  it("registers only with host permissions and keeps a host tool of the same name", () => fixture(async f => {
    const tools: ToolDefinition[] = []
    registerWatchVideoTool({ add: t => { tools.push(t) } }, f.host, f.open)
    expect(tools).toHaveLength(0)
    const ctx = { ...f.host, model: { list: async () => ({ data: [] }) } } as unknown as PluginContext
    registerWatchVideoTool({ add: t => { tools.push(t) }, get: () => ({}) as ToolDefinition }, ctx, f.open)
    expect(tools).toHaveLength(0)
    registerWatchVideoTool({ add: t => { tools.push(t) } }, ctx, f.open)
    expect(tools[0]).toMatchObject({ name: WATCH_VIDEO_TOOL, options: { codemode: false, permission: "read" } })
    expect(isWatchVideoTool(WATCH_VIDEO_TOOL, WATCH_VIDEO_DESCRIPTION)).toBe(true)
    expect(isWatchVideoTool(WATCH_VIDEO_TOOL, "Another tool")).toBe(false)
  }))
})
