import { extractCursorPromptImages } from "../src/image-input.js"
import { describe, expect, it } from "bun:test"
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { withTempHostCache } from "./host-cache.js"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { attachmentLimits, USER_ATTACHMENTS } from "../src/attachment-limits.js"
import { imageContentHash } from "../src/image-bytes.js"
import { cursorImageSaveTool } from "../src/image-save-tool.js"
import {
  DEFAULT_NATIVE_MEDIA, GENERATION_OPTION, MAX_INLINE_VIDEO_BYTES, MEDIA_REJECTION_PREFIX, VIDEO_OPTION, modelMatches, nativeAccess, nativeSelection,
  parseNativeMedia, readPdfPart, readVideoPart, restoreSelectedVideos,
} from "../src/native-media.js"
import {
  ARTIFACT_DESCRIPTION, CURSOR_ARTIFACT_SAVE_TOOL, generationNotice, missingGenerationNotice,
  nativeRunMedia, planNativeArtifact, recordNativeReceipt, videoTask,
} from "../src/native-output.js"
import { modelsToCatalogModelMap } from "../src/opencode2/catalog.js"
import { leaveFailedMediaInHistory, scopeMediaRequest } from "../src/opencode2/media-commands.js"
import { watchVideoDescription } from "../src/opencode2/watch-video.js"
import { selectTurnVideos } from "../src/opencode2/native-video.js"
import { admitAttachments, includeAttachments } from "../src/opencode2/attachment-input.js"
import type { PluginContext, SessionContext, SessionPrompt } from "../src/opencode2/types.js"
import { collectReachableConversationBlobIds } from "../src/protocol/blob-reachability.js"
import { inspectConversationBlobGraph, setConversationBlob, clearConversationBlobs } from "../src/protocol/blob-store.js"
import { decodeGenerateImageQuery } from "../src/protocol/generate-image.js"
import { decodeMessageSparse, getMessageTypes } from "../src/protocol/messages.js"
import { buildRunRequest } from "../src/protocol/request.js"
import { readAllFields } from "../src/protocol/struct.js"
import { parseDisplayToolCall, resolveBridgedOpenCodeToolCall } from "../src/protocol/tool-call-bridge.js"
import { binaryWritePayload, buildExecClientMessages, parseExecServerMessage } from "../src/protocol/tools.js"
import { modelToolAliases } from "../src/turn-tools.js"
import { collectBinaryWriteFacts } from "../src/write-dispatch.js"

const fixture = JSON.parse(readFileSync(new URL("./fixtures/grok-build-media.vendor.json", import.meta.url), "utf8"))
const vector = (key: string) => Buffer.from(fixture[key], "hex")
const pdf = Buffer.from("%PDF-1.4\n%%EOF\n")
const mp4 = vector("mp4Shape")
const videoModel = "gemini-3.1-pro"
const pdfModel = "gpt-6.3-astra"
const config = parseNativeMedia({ pdfModels: [pdfModel, videoModel], videoModels: [videoModel],
  generatedVideo: true, restrictAttachmentTools: true })!
const access = nativeAccess(config, videoModel)
const video = { type: "file", filename: "a.mp4", data: mp4, mediaType: "video/mp4" } as const
const document = { type: "file", filename: "../a.pdf", data: pdf, mediaType: "application/pdf" } as const
const documentSelection = nativeSelection([{ role: "user", content: [document] }], access)
const field = (wire: Uint8Array, ...tags: number[]) => tags.reduce((bytes, tag) => {
  const value = readAllFields(bytes).find(f => f.fn === tag && f.wt === 2)?.bytes
  if (!value) throw new Error(`Missing length-delimited field ${tag}`)
  return value
}, wire)

describe("native media defaults", () => {
  it("are on when the option is absent, and false turns everything off", () => {
    for (const absent of [undefined, null, true, {}]) {
      expect(parseNativeMedia(absent), String(absent)).toEqual({ ...DEFAULT_NATIVE_MEDIA,
        pdfModels: [...DEFAULT_NATIVE_MEDIA.pdfModels!], videoModels: [...DEFAULT_NATIVE_MEDIA.videoModels!] })
    }
    expect(DEFAULT_NATIVE_MEDIA).toEqual({ pdfModels: ["gpt-6.3-astra*", "gemini-*"], pdfPages: true,
      videoModels: ["gemini-*"], imagePaths: true, generatedVideo: true, restrictAttachmentTools: false })
    expect(parseNativeMedia(false)).toBeUndefined()
    const defaults = parseNativeMedia(undefined)
    expect(nativeAccess(defaults, "gpt-6.3-astra")).toEqual({ pdf: true, pdfPages: true, video: false, generatedVideo: true })
    expect(nativeAccess(defaults, "gpt-6.3-astra-1m")).toMatchObject({ pdf: true, video: false })
    expect(nativeAccess(defaults, "gemini-4-neon")).toMatchObject({ pdf: true, video: true })
    for (const other of ["composer-2.5", "claude-5-sonnet", "gpt-6.2", "grok-4.7"]) {
      expect(nativeAccess(defaults, other), other).toMatchObject({ pdf: false, pdfPages: false, video: false })
    }
  })

  it("lets an object override single fields and keeps the other defaults", () => {
    expect(parseNativeMedia({ imagePaths: false })).toMatchObject({ imagePaths: false, generatedVideo: true, pdfPages: true })
    expect(parseNativeMedia({ pdfModels: ["claude-5-sonnet"] })?.pdfModels).toEqual(["claude-5-sonnet"])
    expect(parseNativeMedia({ videoModels: [] })?.videoModels).toEqual([])
    expect(parseNativeMedia({ restrictAttachmentTools: true })?.restrictAttachmentTools).toBe(true)
    // A non-boolean flag is no setting: it keeps the default rather than reading as true or false.
    expect(parseNativeMedia({ generatedVideo: "false" })?.generatedVideo).toBe(true)
    expect(parseNativeMedia({ pdfModels: [], videoModels: [], generatedVideo: false, imagePaths: false })).toBeUndefined()
  })

  it("matches exact ids and trailing-star prefixes only", () => {
    expect(modelMatches(["gpt-6.3-astra"], "gpt-6.3-astra")).toBe(true)
    expect(modelMatches(["gpt-6.3-astra"], "gpt-6.3-astra-1m")).toBe(false)
    expect(modelMatches(["gpt-6.3-astra*"], "gpt-6.3-astra-1m")).toBe(true)
    expect(modelMatches(["gemini-*"], "gemini-5-pro")).toBe(true)
    expect(modelMatches(["gemini-*"], "gemini")).toBe(false)
    expect(modelMatches(["gemini-*"], "")).toBe(false)
    expect(modelMatches(undefined, "gemini-5-pro")).toBe(false)
    // Only a trailing star after a non-empty prefix is a pattern; others are dropped.
    expect(parseNativeMedia({ pdfModels: ["*", "g*mini", "gpt-*-astra", "gemini-*"] })?.pdfModels).toEqual(["gemini-*"])
    const explicit = parseNativeMedia({ videoModels: ["*", "a*b", "future-*", "gemini-*"] })
    expect(explicit?.videoModels).toEqual(["future-*", "gemini-*"])
    expect(nativeAccess(explicit, "future-1").video).toBe(true)
    expect(nativeAccess(parseNativeMedia(true), "future-1").video).toBe(false)
    expect(nativeAccess({ videoModels: ["gemini-*"], pdfModels: [] }, "gpt-6.3-astra").video).toBe(false)
  })
})

describe("Grok Build native media wire", () => {
  it("matches the independent field numbers, names, scalar types and lists", () => {
    const scalars: Record<string, string> = { 1: "double", 2: "float", 8: "bool", 9: "string", 12: "bytes", 13: "uint32" }
    for (const declaration of fixture.definitions as string[]) {
      const [message, ...fields] = declaration.split("|")
      const type = getMessageTypes().lookupType(message === "GenerateImageArgs" ? "GenerateImageToolArgs" : message!)
      for (const clause of fields) {
        const [id, name, kind] = clause.split(" ")
        const actual = type.fieldsById[Number(id)]!
        expect(actual.name).toBe(name)
        expect(actual.repeated).toBe(kind!.endsWith("*"))
        if (!kind!.startsWith("#")) expect(actual.type).toBe(scalars[kind!.replace(/[?*]$/, "")])
      }
    }
    expect(getMessageTypes().lookupType("GenerateVideoUploaded").fieldsById[1]).toBeUndefined()
  })

  it("keeps original mixed bytes, independent filenames and identities in the current user action", () => {
    const selection = nativeSelection([
      { role: "user", content: [document] }, { role: "assistant", content: [{ type: "text", text: "past" }] },
      { role: "user", content: [document] }, { role: "system", content: "note" },
      { role: "user", content: [video] },
    ], access)
    expect(selection.bytes).toBe(pdf.length + mp4.length)
    const input = { modelId: videoModel, conversationId: "c", text: "inspect", selection,
      images: [{ filename: "i.png", mimeType: "image/png", data: Uint8Array.of(1, 2) }] }
    const selected = field(buildRunRequest(input), 1, 2, 1, 1, 3)
    expect(readAllFields(selected).map(f => f.fn).sort((a, b) => a - b)).toEqual([1, 23, 25])
    expect(Buffer.from(field(selected, 1, 8)).toString("hex")).toBe("0102")
    expect(Buffer.from(field(selected, 25, 8))).toEqual(pdf)
    expect(Buffer.from(field(selected, 25, 3)).toString()).toBe("a.pdf")
    expect(Buffer.from(field(selected, 25, 4)).toString()).toBe("application/pdf")
    expect(Buffer.from(field(selected, 23, 8))).toEqual(mp4)
    expect(Buffer.from(field(selected, 23, 10)).toString()).toBe("a.mp4")
    expect(Buffer.from(field(selected, 23, 7)).toString()).toBe("video/mp4")
    expect(readAllFields(field(selected, 23)).some(f => f.fn === 12 && f.varint !== 0)).toBe(false)
    expect(field(selected, 23, 2)).not.toEqual(field(selected, 25, 2))
    for (const action of ["resume", "summarize"] as const) {
      const wire = Buffer.from(buildRunRequest({ ...input, action }))
      expect(wire.includes(pdf) || wire.includes(mp4)).toBe(false)
    }
  })

  it("follows both attachment reference forms out of the checkpoint", () => {
    const blobs = new Map([["t", Buffer.from("0a030a0175", "hex")], ["u", vector("videoBlobAndDocumentBlob")],
      ["d", pdf], ["v", mp4]])
    const refs = collectReachableConversationBlobIds(Buffer.from("420174", "hex"), key => blobs.get(Buffer.from(key).toString()))
    expect([...refs].sort()).toEqual(["64", "74", "75", "76"])
  })

  it("detects known inline video even when another reference is missing, without allowing pruning", () => {
    const conversation = "video-history-fixture"
    const checkpoint = Buffer.from("420174", "hex")
    const stats = (wire: string) => {
      setConversationBlob(conversation, Buffer.from("t"), Buffer.from("0a030a0175", "hex"))
      setConversationBlob(conversation, Buffer.from("u"), Buffer.from(wire, "hex"))
      return inspectConversationBlobGraph(conversation, checkpoint)
    }
    try {
      // UserMessage #3 > selected_videos #23 > blob_id #1; field 12 is materialize_to_filesystem.
      expect(stats("1a06ba01030a0176").inlineVideo).toBe(true)
      const missing = Buffer.concat([Buffer.from([0x1a, 32]), Buffer.alloc(32, 0xff)])
      for (const state of [Buffer.concat([missing, checkpoint]), Buffer.concat([checkpoint, missing])]) {
        expect(inspectConversationBlobGraph(conversation, state)).toMatchObject({ complete: false, inlineVideo: true })
      }
      expect(() => collectReachableConversationBlobIds(missing, () => undefined)).toThrow("missing referenced blob")
      expect(stats("1a08ba01050a01766000").inlineVideo).toBe(true)
      expect(stats("1a08ba01050a01766001").inlineVideo).toBeUndefined()
      expect(stats("1a06ca01030a0176").inlineVideo).toBeUndefined()
      expect(stats("1a06ba01031a0176").inlineVideo).toBeUndefined()
      const partial = stats("1a06ba01030a0176ff")
      expect(partial.complete).toBe(false)
      expect(partial.inlineVideo).toBeUndefined()
    } finally { clearConversationBlobs(conversation) }
  })

  it("keeps ASCII PDF WriteArgs binary only for an uploads copy and emits only typed read bytes", () => {
    const body = decodeMessageSparse("WriteArgs", vector("pdfWrite"))
    // An ordinary model-authored PDF keeps the host's text write.
    const ordinary = parseExecServerMessage({ id: 1, write_args: body })!
    expect(ordinary.args.content).toBe(pdf.toString())
    expect(binaryWritePayload(ordinary)).toBeUndefined()
    for (const target of ["/p/uploads/a.pdf", "C:\\p\\uploads\\a.pdf"]) {
      const parsed = parseExecServerMessage({ id: 1, write_args: { ...body, path: target } })!
      expect(parsed.args.content).toBeUndefined()
      expect(Buffer.from(binaryWritePayload(parsed)!.data)).toEqual(pdf)
    }
    const input = { execId: 8, resultField: "read_result", toolName: "read", resultMetadata: { path: "a.pdf" },
      output: "PDF read successfully", pdfData: pdf }
    const success = field(buildExecClientMessages(input)[0]!, 2, 7, 1)
    expect(Buffer.from(field(success, 5))).toEqual(pdf)
    expect(readAllFields(success).some(f => f.fn === 2)).toBe(false)
    for (const extra of [{ error: "denied" }, { interrupted: true }, { resultField: "mcp_result" }, { toolName: "other" }]) {
      expect(buildExecClientMessages({ ...input, ...extra }).some(wire => Buffer.from(wire).includes(pdf))).toBe(false)
    }
  })

  it("does not credit another generation or an unrelated artifact with a local save", () => {
    const media = nativeRunMedia(access, undefined, "video")
    media.command!.callId = "current"
    media.command!.started = true
    const completed = decodeMessageSparse("ToolCall", vector("completed"))
    recordNativeReceipt(media, { generatedKind: "video" }, "unmatched.mp4")
    recordNativeReceipt(media, { generatedKind: "video", generateVideoCallId: "previous" }, "old.mp4")
    recordNativeReceipt(media, { generatedKind: "image", generateImageCallId: "current" }, "image.png")
    expect(missingGenerationNotice(media)).toContain("no local save")
    expect(generationNotice(media, "current", completed)).toContain("without a corresponding")
    recordNativeReceipt(media, { generatedKind: "video", generateVideoCallId: "current" }, "new.mp4")
    expect(generationNotice(media, "current", completed)).toBeUndefined()
    expect(generationNotice(media, "other", completed)).toContain("without a corresponding")
  })

  it("reads aspect, keyframes and completion, without executing displays or exposing uploads", () => {
    expect(decodeGenerateImageQuery(vector("imageQuery"))).toEqual({ description: "lake", filePath: "a.png",
      referenceImagePaths: ["i.png"], toolCallId: "img-1", aspectRatio: "16:9" })
    const call = decodeMessageSparse("ToolCall", vector("videoCall"))
    expect(call).toMatchObject({ generate_video_tool_call: { args: {
      prompt: "lake", file_path: "a.mp4", image_path: "i.png", reference_image_paths: ["r.png"],
      duration_seconds: 4, aspect_ratio: "16:9", resolution: "720p", last_frame_path: "z.png",
      keyframes: [{ image_path: "k.png", timestamp_seconds: 0.5 }],
    } } })
    const display = parseDisplayToolCall("v", call)!
    expect(display.preferredToolName).toBe("generatevideo")
    expect(resolveBridgedOpenCodeToolCall(display, ["generatevideo", "generate_video", "write"])).toBeUndefined()
    const media = nativeRunMedia(access, undefined, "video")
    const completed = decodeMessageSparse("ToolCall", vector("completed"))
    expect(missingGenerationNotice(media)).toContain("No local GenerateVideo")
    expect(generationNotice(media, "v", completed)).toContain("without")
    recordNativeReceipt(media, { generateVideoCallId: "v", generatedKind: "video" }, "a.mp4")
    expect(generationNotice(media, "v", completed)).toBeUndefined()
    expect(generationNotice(media, "e", decodeMessageSparse("ToolCall", vector("error")))).toContain("failed")
    const uploaded = decodeMessageSparse("ToolCall", vector("uploaded"))
    expect(JSON.stringify(uploaded)).not.toContain("not-for-display")
    expect(generationNotice(media, "u", uploaded)).toContain("remote video upload")
  })
})

const event = (messages: SessionContext["messages"]): SessionContext => ({
  model: { providerID: "cursor", id: videoModel }, system: [], sessionID: "s", agent: "build", messages,
  tools: {
    read: { description: "read", input: {} }, shell: { description: "shell", input: {} },
    cursor_image_save: { description: cursorImageSaveTool.description, input: {} },
    cursor_artifact_save: { description: ARTIFACT_DESCRIPTION, input: {} },
    other: { description: "a second generator", input: {} },
  },
})

describe("strict video path requests", () => {
  const strict = parseNativeMedia({ strictNative: true })!
  const message = (text: string) => ({ role: "user", id: "a", content: [{ type: "text", text }] })
  const reader = { description: watchVideoDescription(180, true), input: {} }
  const path = message("视频路径：C:\\Users\\User\\PixPin\\Temp\\demo.mp4")
  it.each([
    "视频路径：C:\\Users\\User\\PixPin\\Temp\\demo.mp4",
    "D:\\local video\\demo.MP4",
    "帮我看看“C:\\录像\\测试.mp4”讲了什么？",
    "Watch ./capture.webm",
    "帮我看看 D:\\test\\demo.mp4",
    "分析 D:\\下载\\demo.mp4",
    "Watch /tmp/delete/movie.mp4",
    "Analyze /tmp/test.mp4",
    "看一下test.mp4",
    'What is in the clip?\nAttached file: "C:\\Temp\\demo.mp4"',
    'What does this video show? demo.mp4',
    "What two four digit numbers are shown in order in this video? Which direction does the square move, what color is it and what word is spoken? Answer briefly.\nVideo path: C:\\test\\sample.mp4",
    "这个方块往哪个方向移动？\n视频路径：D:\\录像.mp4",
    "Which direction does the square move in /work/test.mp4?",
    "请看看视频内容，讲了什么？\n视频路径：D:\\录像\\改名.mp4",
    "file:///work/capture.webm",
    "video path: /work/demo.mp4",
    "Describe the recording.\n\"/work/demo 1.mp4\"",
    "看看 demo.mov 中的内容",
  ])("stops an unsupported video before tool execution: %s", text => {
    for (const wire of ["gpt-6.3-astra", "claude-opus-5-6", "future-video", undefined]) {
      expect(() => scopeMediaRequest(event([message(text)]), strict, wire, true)).toThrow("Strict native video")
    }
  })

  it.each([
    "Write a converter that produces movie.mp4",
    "Rename /tmp/watch/movie.mp4",
    "查看 D:\\下载\\test.mp4 的大小",
    "帮我看看这个文件怎么重命名：D:\\工作\\录像.mp4",
    "视频路径：D:\\录像.mp4，帮忙移动到下载目录",
    "视频路径：D:\\录像.mp4\n帮我压缩这个文件",
    "看一下这个路径是否存在\nC:\\v.mp4",
    "查看 /tmp/clip.mp4 文件大小和视频格式",
    "Does this model support video?\nvideo path: /tmp/movie.mp4",
    "How can I watch /work/draft.mp4 in the browser?",
    "Please edit the script to rename /tmp/clip.mp4 after encoding",
    "ffmpeg -i \"C:\\source.mp4\" out.webm",
    "fix the /tmp/demo.mp4 loader",
    "Watch https://example.invalid/clip.mp4",
    "Describe the API\n\x60\x60\x60js\nconst file = '/demo.mp4'\n\x60\x60\x60",
    "帮我看看这个脚本怎么用 ffmpeg -i test.mp4 out.webm",
    "看看 /tmp/clip.mp4.ts 的解析函数",
    "帮我看一下这个文件名匹配正则 \\.mp4$",
  ])("preserves ordinary tools for non-video work: %s", text => {
    const current = event([message(text)])
    scopeMediaRequest(current, strict, pdfModel, true)
    expect(current.tools.shell).toBeDefined()
  })

  const checkpoint = "<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n" +
    "<summary>\nReview the video pipeline.\n</summary>\n\n<recent-context>\n[User]: 看看还有什么问题\n" +
    "[Tool]: clip.mp4 2.19MB\n</recent-context>\n</conversation-checkpoint>"

  it("does not turn compacted tool output into a video request on resume or Continue", () => {
    for (const text of [checkpoint, checkpoint.replaceAll("\n", "\r\n"),
      "<conversation-checkpoint>\n<summary>\nWatch /tmp/example.mp4\n</summary>\n</conversation-checkpoint>"]) {
      for (const tail of [[], [message("Continue")], [message("Continue"), message("Continue")]]) {
        const current = event([message(text), ...tail])
        scopeMediaRequest(current, strict, "claude-opus-5-6-1m", true)
        expect(current.tools.shell).toBeDefined()
        expect(current.messages[0]).toEqual(message(text))
      }
    }
  })

  it("still enforces real media after compacted history, including the same text or another part", () => {
    const combined = { ...message(checkpoint), content: [...message(checkpoint).content, ...path.content] }
    for (const messages of [[message(checkpoint), path], [combined],
      [message(checkpoint + "\nWatch /tmp/new.mp4")], [message("<conversation-checkpoint>\nWatch /tmp/new.mp4")]]) {
      expect(() => scopeMediaRequest(event(messages), strict, "claude-opus-5-6", true)).toThrow("Strict native video")
    }
    const attached = { ...message(checkpoint), content: [...message(checkpoint).content,
      { type: "media", media: { mediaType: "video/mp4" } }] }
    expect(() => scopeMediaRequest(event([attached]), strict, "claude-opus-5-6", true)).toThrow("video")
  })

  it("keeps a rejected video out after the next request runs a tool", async () => {
    const next = { ...message("read check.txt"), id: "b" }
    const steps = [{ role: "assistant", content: [] }, { role: "tool", content: [] }]
    const current = event([path, next, ...steps])
    await leaveFailedMediaInHistory(current, async () => [
      { type: "user", id: "a" },
      { type: "idle", outcome: "failed", error: { message: "Grok Build attachment rejected: Strict native video" } },
      { type: "user", id: "b" },
    ], true)
    expect(current.messages).toEqual([next, ...steps])
    scopeMediaRequest(current, strict, "gpt-6.3-astra", true)
    expect(current.tools.shell).toBeDefined()
  })

  it("scopes only the active batch and never invents a reader grant", async () => {
    for (const messages of [[path], [path, { role: "assistant", content: [] }, { role: "tool", content: [] }]]) {
      const current = event(messages)
      current.tools.cursor_watch_video = reader
      current.tools.glob = { description: "glob", input: {} }
      current.tools.mcp_exec = { description: "shell", input: {} }
      scopeMediaRequest(current, strict, videoModel, true)
      expect(Object.keys(current.tools).sort()).toEqual(["cursor_watch_video", "glob", "read"])
      expect(current.messages).toEqual(messages)
      expect(current.options).toEqual({ cursorStrictVideoPath: true })
    }
    const direct = event([{ role: "user", content: [{ type: "media", media: { mediaType: "video/mp4" } }] }])
    direct.tools.cursor_watch_video = reader
    scopeMediaRequest(direct, strict, videoModel, true)
    expect(Object.keys(direct.tools)).toEqual(["read"])
    const foreign = { ...event([path]), model: { id: videoModel, providerID: "foreign" } }
    scopeMediaRequest(foreign, strict, pdfModel, true)
    expect(foreign.tools.shell).toBeDefined()
    const disabled = event([path])
    scopeMediaRequest(disabled, config, pdfModel, true)
    expect(disabled.tools.shell).toBeDefined()
    const fake = event([path])
    fake.tools.cursor_watch_video = { description: "Other tool", input: {} }
    expect(() => scopeMediaRequest(fake, strict, videoModel, true)).toThrow("reader is unavailable")
    expect(() => scopeMediaRequest(event([path]), strict, videoModel, true)).toThrow("reader is unavailable")
    const next = { ...message("Run unit tests"), id: "b" }
    const later = event([path, { role: "assistant", content: [] }, next])
    scopeMediaRequest(later, strict, pdfModel, true)
    expect(later.tools.shell).toBeDefined()
    const retry = event([path, next])
    await leaveFailedMediaInHistory(retry, async () => [
      { type: "user", id: "a" }, { type: "idle", outcome: "failed", error: { message: MEDIA_REJECTION_PREFIX + "Strict native video" } },
      { type: "user", id: "b" },
    ], true)
    scopeMediaRequest(retry, strict, pdfModel, true)
    expect(retry.messages).toEqual([next])
    expect(retry.tools.shell).toBeDefined()
  })
})

describe("request-local native media", () => {
  it.each(["read", "external_directory", "model", "replaced", "removed", "disabled", "batch", "resource", "root alias"])(
    "revalidates a queued local image: %s", mode => withTempHostCache(async cache => {
      const root = realpathSync.native(cache)
      const directory = path.join(root, "workspace")
      if (mode === "root alias") symlinkSync(root, directory, "junction")
      else mkdirSync(directory)
      const name = mode === "resource" && process.platform !== "win32" ? "one\\two.png" : "image.png"
      const file = path.join(mode === "root alias" ? directory : root, name)
      const bytes = Buffer.from("89504e470d0a1a0a00", "hex")
      writeFileSync(file, bytes)
      const checks: string[] = []
      let delivering = false
      const host = { location: { directory },
        permission: { assert: async ({ action, resources }: { action: string; resources: string[] }) => {
          checks.push(...resources)
          if (delivering && action === mode) throw new Error("revoked " + action)
        } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const opts = { ...config, originalImages: true }
      const limits = attachmentLimits(opts)
      const queue = async (id: string, uri: string) => {
        const request: SessionPrompt = { sessionID: "s", messageID: id, delivery: "steer",
          prompt: { text: "inspect", files: [{ uri, name: "image.png" }] } }
        await admitAttachments(host, request, opts, () => ({ wire: videoModel, limits }))
        expect(request.delivery).toBe("queue")
        return { role: "user", id, metadata: request.metadata, content: [] }
      }
      const messages = mode === "batch" ? [await queue("first", "data:image/png;base64," + bytes.toString("base64"))] : []
      messages.push(await queue("m", pathToFileURL(file).href))
      const turn = event(messages)
      delivering = true
      if (["removed", "replaced", "batch"].includes(mode)) {
        renameSync(file, file + ".old")
        if (mode !== "removed") writeFileSync(file, bytes)
      }
      const delivery = includeAttachments(host, turn, mode === "disabled" ? config : opts,
        mode === "model" ? pdfModel : videoModel, limits)
      if (mode === "resource" || mode === "root alias") {
        await delivery
        const resources = mode === "root alias" ? [name] : [path.join(root, "*"), file].map(s => s.split(path.sep).join("/"))
        expect(checks).toEqual([...resources, ...resources])
        expect(turn.messages[0].content).toHaveLength(1)
      } else {
        const reason = mode === "read" || mode === "external_directory" ? "revoked " + mode : MEDIA_REJECTION_PREFIX
        await expect(delivery).rejects.toThrow(reason)
        expect(messages.every(m => m.content.length === 0)).toBe(true)
      }
    }))

  it("keeps an explicit image or budget policy even when other media features are off", () => {
    const off = { pdfModels: [], videoModels: [], generatedVideo: false, imagePaths: false }
    expect(parseNativeMedia({ ...off, originalImages: true })).toMatchObject({ ...off, originalImages: true })
    expect(parseNativeMedia({ ...off, maxRequestBytes: 9000 })).toMatchObject({ ...off, maxRequestBytes: 9000 })
    expect(parseNativeMedia({ ...off, maxRequestBytes: -1 })).toBeUndefined()
  })

  it("checks read permission before stat and reports missing files and invalid URIs in context", () =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const calls: string[] = []
      let denied = true
      const host = { location: { directory },
        permission: { assert: async ({ action }: { action: string }) => {
          calls.push(action)
          if (denied) throw new Error("read denied")
        } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const file = pathToFileURL(path.join(directory, "missing.png")).href
      const opts = { ...config, originalImages: true }
      const limits = attachmentLimits(opts)
      const admit = async (uri: string) => {
        const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
          prompt: { text: "inspect", files: [{ uri }] } }
        await admitAttachments(host, prompt, opts, () => ({ wire: videoModel, limits }))
        expect(prompt.prompt.files).toEqual([])
        expect(prompt.delivery).toBe("queue")
        expect(JSON.stringify(prompt.metadata)).not.toContain("missing.png")
        const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [] }])
        await expect(includeAttachments(host, turn, opts, videoModel, limits)).rejects.toThrow(MEDIA_REJECTION_PREFIX)
      }
      await expect(admit(file)).rejects.toThrow("read denied")
      denied = false
      await admit(file)
      await admit(file.replace("missing", "invalid%2Fmissing"))
      expect(calls).toEqual(["read", "read"])
    }))

  it.each([true, false])("carries the original PNG through message lowering (small image opt-in: %p)", async small => {
    const raw = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(small ? 32 : 300 * 1024)])
    const opts = parseNativeMedia({ maxAttachmentBytes: 49283072, originalImages: small })!
    const limits = attachmentLimits(opts)
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) } } as unknown as PluginContext
    const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "queue", prompt: {
      text: "inspect", files: [{ name: "input.png", uri: "data:image/png;base64," + raw.toString("base64") }],
    } }
    await admitAttachments(host, prompt, opts, () => ({ wire: videoModel, limits }))
    expect(prompt.prompt.files).toEqual([])
    const active = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [] }])
    await includeAttachments(host, active, opts, videoModel, limits)
    selectTurnVideos(active, videoModel, limits, true, true)
    const lowered = restoreSelectedVideos({ prompt: active.messages, providerOptions: { cursor: JSON.parse(JSON.stringify(active.options)) } }, videoModel, opts)
    const part = lowered.prompt[0]?.content[0]
    expect(part).toMatchObject({ type: "file", mediaType: "image/png", filename: "input.png" })
    expect(typeof part === "object" && part.type === "file" && part.data === raw.toString("base64")).toBe(true)
  })

  it.each(["claude-opus-5-6", "future-provider-model"])("forwards three Desktop PNGs for unprobed %s", wire =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const id = wire + "-1m"
      const opts = { ...config, originalImages: true }
      const limits = attachmentLimits(opts)
      const images = [1, 2, 3].map(n => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, n]))
      const attachments = images.map((bytes, i) => {
        const name = i + ".png"
        const file = path.join(directory, name)
        writeFileSync(file, bytes)
        return { path: file, name, mime: "image/png" }
      })
      const actions: string[] = []
      const host = { location: { directory },
        permission: { assert: async ({ action }: { action: string }) => { actions.push(action) } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id } }) },
      } as unknown as PluginContext
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "queue",
        prompt: { text: attachments.map(a => "Attached file: `" + a.path + "`").join("\n") },
        metadata: { model: { providerID: "cursor", modelID: id, variant: "xhigh" }, attachments } }
      await admitAttachments(host, prompt, opts, () => ({ wire, limits }))
      const active = event([{ role: "user", id: "m", metadata: prompt.metadata,
        content: [{ type: "text", text: prompt.prompt.text }] }])
      active.model.id = id
      await includeAttachments(host, active, opts, wire, limits)
      expect(actions).toEqual(Array(6).fill("read"))
      scopeMediaRequest(active, opts, wire, true)
      selectTurnVideos(active, wire, limits, false, false)
      const lowered = restoreSelectedVideos({ prompt: active.messages,
        providerOptions: { cursor: JSON.parse(JSON.stringify(active.options)) } }, wire, opts)
      const first = lowered.prompt[0]
      if (first?.role !== "user") throw new Error("Expected user message")
      expect(first.content.filter(p => p.type === "file")).toEqual(images.map((bytes, i) =>
        ({ type: "file", mediaType: "image/png", filename: i + ".png", data: bytes.toString("base64") })))
      const sent = await extractCursorPromptImages(lowered.prompt, first, { liveBatchStart: 0 })
      const request = buildRunRequest({ modelId: wire, conversationId: "s", text: "inspect", images: sent.images })
      const selection = field(request, 1, 2, 1, 1, 3)
      expect(readAllFields(selection).filter(f => f.fn === 1).map(f => Buffer.from(field(f.bytes!, 8)))).toEqual(images)
    }))

  it.each([true, false])("authorizes the desktop clip twice and forwards it once (explicit model: %p)", explicit =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const file = path.join(directory, "clip.mp4")
      writeFileSync(file, mp4)
      const actions: string[] = []
      const host = { location: { directory },
        permission: { assert: async ({ action }: { action: string }) => { actions.push(action) } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
        prompt: { text: "Attached file: `" + file + "`", files: [{ uri: pathToFileURL(file).href }] },
        metadata: { ...(explicit ? { model: { providerID: "cursor", modelID: videoModel } } : {}),
          attachments: [{ path: file, name: "clip.mp4", mime: "application/octet-stream" }] } }
      const limits = attachmentLimits(config)
      const wrong = { ...prompt, metadata: { ...prompt.metadata, model: { providerID: "other", modelID: videoModel } },
        prompt: { text: prompt.prompt.text } }
      await admitAttachments(host, wrong, config, () => ({ wire: videoModel, limits }))
      expect(wrong.delivery).toBe("steer")
      expect(actions).toEqual([])
      await admitAttachments(host, prompt, config, () => ({ wire: videoModel, limits }))
      expect(prompt.delivery).toBe("queue")
      expect(prompt.prompt.files).toEqual([])
      const turn = () => event([{ role: "user", id: "m", metadata: prompt.metadata,
        content: [{ type: "text", text: "inspect\n" + prompt.prompt.text }] }])
      const active = turn()
      await includeAttachments(host, active, config, videoModel, limits)
      expect(actions).toEqual(["read", "read"])
      expect(active.messages[0].content[0].text).toBe("inspect\n[Original video attached inline]")
      expect(prompt.prompt.text).toContain(file)
      scopeMediaRequest(active, config, videoModel, true)
      selectTurnVideos(active, videoModel, limits, true, true)
      const lowered = restoreSelectedVideos({ prompt: active.messages, providerOptions: { cursor: JSON.parse(JSON.stringify(active.options)) } }, videoModel, config)
      const selected = nativeSelection(lowered.prompt, access)
      expect(selected.videos).toHaveLength(1)
      expect(Buffer.from(selected.videos[0]!.data)).toEqual(mp4)
      writeFileSync(file, "changed")
      await expect(includeAttachments(host, turn(), config, videoModel, limits)).rejects.toThrow("changed")
    }))

  it("queues original bytes in strict mode and rechecks a future model grant on delivery", async () => {
    const wire = "future-video"
    const options = parseNativeMedia({ strictNative: true, originalImages: false, videoModels: [wire] })!
    expect(options.originalImages).toBe(true)
    const limits = attachmentLimits(options)
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: wire } }) } } as unknown as PluginContext
    const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
      prompt: { text: "inspect", files: [{ uri: "data:video/mp4;base64," + mp4.toString("base64") }] } }
    await admitAttachments(host, prompt, options, () => ({ wire, limits }))
    expect(prompt.delivery).toBe("queue")
    expect(prompt.prompt.files).toEqual([])
    const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [] }])
    turn.model.id = wire
    await expect(includeAttachments(host, turn, { ...options, videoModels: [] }, wire, limits)).rejects.toThrow()
    expect(turn.messages[0]?.content).toEqual([])
    await includeAttachments(host, turn, options, wire, limits)
    selectTurnVideos(turn, wire, limits, true)
    const lowered = restoreSelectedVideos({ prompt: turn.messages, providerOptions: { cursor: JSON.parse(JSON.stringify(turn.options)) } }, wire, options)
    expect(Buffer.from(nativeSelection(lowered.prompt, nativeAccess(options, wire)).videos[0]!.data)).toEqual(mp4)
  })

  it("leaves the path of a convertible clip to cursor_watch_video on a model with video input", async () => {
    const host = { permission: { assert: async () => { throw new Error("the tool asks, not the prompt hook") } },
      location: { directory: path.resolve(".") },
      session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) } } as unknown as PluginContext
    const limits = attachmentLimits(config)
    const admit = async (file: string, desktop: boolean, options = config) => {
      const line = "Attached file: `" + file + "`"
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
        prompt: { text: desktop ? "look\n" + line : "look", files: [{ uri: pathToFileURL(file).href }] },
        metadata: desktop ? { attachments: [{ path: file, name: path.basename(file) }] } : {} }
      await admitAttachments(host, prompt, options, () => ({ wire: videoModel, limits }))
      return { prompt, line }
    }
    for (const desktop of [true, false]) {
      const { prompt, line } = await admit(path.resolve("clip.MOV"), desktop)
      expect(prompt.prompt).toEqual({ text: "look\n" + line, files: [] })
      expect(prompt.delivery).toBe("steer")
      expect(prompt.metadata?.[USER_ATTACHMENTS]).toBeUndefined()
      const blocked = await admit(path.resolve("clip.MOV"), desktop, { ...config, strictNative: true })
      expect(blocked.prompt.metadata?.[USER_ATTACHMENTS]).toMatchObject({ rejection: expect.stringContaining("MP4 and WebM") })
      const playlist = await admit(path.resolve("list.m3u8"), desktop)
      expect(playlist.prompt.metadata?.[USER_ATTACHMENTS]).toMatchObject({ rejection: expect.stringContaining("MP4 and WebM") })
    }
  })

  it("rejects explicit desktop paths and data URIs before a host can drop unsupported media", async () => {
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: pdfModel } }) } } as unknown as PluginContext
    for (const ext of ["mp4", "mov", "wav", "mkv", "heic"]) {
      const file = path.resolve("clip." + ext)
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
        prompt: { text: "Attached file: `" + file + "`", files: [] },
        metadata: { model: { providerID: "cursor", modelID: pdfModel }, attachments: [{ path: file, name: path.basename(file) }] } }
      const limits = attachmentLimits(config)
      const target = () => ({ wire: pdfModel, limits })
      const prose = { ...prompt, metadata: {} }
      await admitAttachments(host, prose, config, target)
      expect(prose.delivery).toBe("steer")
      const mention = { ...prompt, metadata: { ...prompt.metadata, attachments: [{ path: file, name: path.basename(file), mentions: [{}] }] } }
      await admitAttachments(host, mention, config, target)
      expect(mention.delivery).toBe("steer")
      await admitAttachments(host, prompt, config, target)
      expect(prompt.delivery).toBe("queue")
      const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [{ type: "text", text: prompt.prompt.text }] }])
      await expect(includeAttachments(host, turn, config, pdfModel, limits)).rejects.toThrow(MEDIA_REJECTION_PREFIX)
    }
    const audio: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
      prompt: { text: "listen", files: [{ uri: "data:audio/wav;base64,AQID" }] } }
    await admitAttachments(host, audio, config, () => ({ wire: pdfModel, limits: attachmentLimits(config) }))
    expect(audio.prompt.files).toEqual([])
    expect(audio.metadata?.[USER_ATTACHMENTS]).toMatchObject({ rejection: expect.stringContaining("audio") })
  })

  it("rejects unsupported fresh media only and recovers on a later text prompt", async () => {
    for (const mime of ["audio/mp3", "video/quicktime", "image/heic"]) {
      const first = { role: "user", id: "a", content: [{ type: "media", media: { mediaType: mime } }] }
      const next = { role: "user", id: "b", content: [{ type: "text", text: "continue" }] }
      const other = event([first])
      other.model.providerID = "another"
      scopeMediaRequest(other, config, videoModel, true)
      scopeMediaRequest(event([first, { role: "assistant", content: [] }, next]), config, videoModel, true)
      scopeMediaRequest(event([first, { role: "assistant", content: [] }, { role: "tool", content: [] }]), config, videoModel, true)
      let message = ""
      try { scopeMediaRequest(event([first]), config, videoModel, true) } catch (error) { message = (error as Error).message }
      expect(message).toStartWith(MEDIA_REJECTION_PREFIX)
      const retry = event([first, next])
      await leaveFailedMediaInHistory(retry, async () => [
        { type: "user", id: "a" }, { type: "idle", outcome: "failed", error: { message } }, { type: "user", id: "b" },
      ])
      expect(retry.messages).toEqual([next])
    }
  })

  it("captures labeled composer images while leaving @ references and small documents to the host", () =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const opts = { ...config, originalImages: true }
      const limits = attachmentLimits(opts)
      const file = path.join(directory, "shot.png")
      const onDisk = Buffer.from("89504e470d0a1a0a01", "hex")
      const inline = Buffer.from("89504e470d0a1a0a02", "hex")
      writeFileSync(file, onDisk)
      const reads: string[] = []
      const host = { location: { directory },
        permission: { assert: async ({ resources }: { resources: string[] }) => { reads.push(...resources) } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const text = "[Image 1] [Image 2] [PDF 1] @ref.png"
      const mention = (label: string) => ({ text: label, start: text.indexOf(label), end: text.indexOf(label) + label.length })
      const doc = { uri: "data:application/pdf;base64," + pdf.toString("base64"), mention: mention("[PDF 1]") }
      const ref = { uri: pathToFileURL(path.join(directory, "ref.png")).href, mention: mention("@ref.png") }
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer", prompt: { text, files: [
        { uri: pathToFileURL(file).href, mention: mention("[Image 1]") },
        { uri: "data:image/png;base64," + inline.toString("base64"), mention: mention("[Image 2]") },
        doc, ref,
      ] } }
      await admitAttachments(host, prompt, opts, () => ({ wire: videoModel, limits }))
      expect(prompt.prompt.files).toEqual([doc, ref])
      expect(prompt.delivery).toBe("queue")
      const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: text }])
      await includeAttachments(host, turn, opts, videoModel, limits)
      expect(reads).toEqual(["shot.png", "shot.png"])
      expect(turn.messages[0]?.content).toEqual([{ type: "text", text }, ...[onDisk, inline].map(data =>
        expect.objectContaining({ media: { mediaType: "image/png", source: { type: "bytes", data } } }))])
    }))

  it("captures Desktop @filename inline bytes only with original images enabled", async () => {
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) } } as unknown as PluginContext
    const opts = { ...config, originalImages: true }
    const limits = attachmentLimits(opts)
    const bytes = Buffer.from("89504e470d0a1a0a01", "hex")
    const file = { uri: "data:image/png;base64," + bytes.toString("base64"), name: "shot.png",
      mention: { start: 0, end: 9, text: "@shot.png" } }
    const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
      prompt: { text: "@shot.png inspect", files: [file] } }
    const resolve = () => ({ wire: videoModel, limits })
    await admitAttachments(host, prompt, config, resolve)
    expect(prompt.prompt.files).toEqual([file])
    expect(prompt.delivery).toBe("steer")
    await admitAttachments(host, prompt, opts, resolve)
    expect(prompt.prompt.files).toEqual([])
    expect(prompt.delivery).toBe("queue")
    const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: prompt.prompt.text }])
    await includeAttachments(host, turn, opts, videoModel, limits)
    expect(turn.messages[0]?.content).toEqual([
      { type: "text", text: prompt.prompt.text },
      { type: "media", filename: "shot.png", media: { mediaType: "image/png", source: { type: "bytes", data: bytes } } },
    ])
  })

  it("keeps labeled images in order around a document the host sends", async () => {
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) } } as unknown as PluginContext
    const opts = { ...config, originalImages: true }
    const limits = attachmentLimits(opts)
    const image = (n: number) => Buffer.from("89504e470d0a1a0a0" + n, "hex")
    const input = (n: number) => ({ uri: "data:image/png;base64," + image(n).toString("base64"), name: n + ".png",
      mention: { start: 0, end: 6, text: "@" + n + ".png" } })
    const doc = { uri: "data:application/pdf;base64," + pdf.toString("base64"), name: "doc.pdf" }
    const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
      prompt: { text: "compare", files: [input(1), doc, input(2)] } }
    await admitAttachments(host, prompt, opts, () => ({ wire: videoModel, limits }))
    expect(prompt.prompt.files).toEqual([doc])
    const sent = { type: "media", filename: "doc.pdf", media: { mediaType: "application/pdf",
      source: { type: "base64", data: pdf.toString("base64") } } }
    const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [sent] }])
    await includeAttachments(host, turn, opts, videoModel, limits)
    expect(turn.messages[0]?.content).toEqual([
      expect.objectContaining({ filename: "1.png", media: { mediaType: "image/png", source: { type: "bytes", data: image(1) } } }),
      sent,
      expect.objectContaining({ filename: "2.png", media: { mediaType: "image/png", source: { type: "bytes", data: image(2) } } }),
    ])
  })

  it("merges larger attachments in source order, preserving host text and old descriptor behavior", async () => {
    const doc = (name: string, before?: number) => ({ mime: document.mediaType, name, before, size: pdf.length, base64: pdf.toString("base64") })
    const hostDoc = { type: "media", filename: "second.pdf", media: { mediaType: document.mediaType } }
    const turn = event([{ role: "user", id: "m", metadata: { [USER_ATTACHMENTS]: {
      session: "s", message: "m", wire: pdfModel, sources: [doc("first.pdf", 0), doc("third.pdf", 1), doc("legacy.pdf")],
    } }, content: [{ type: "text", text: "inspect" }, hostDoc] }])
    await includeAttachments({} as PluginContext, turn, config, pdfModel, attachmentLimits(config))
    expect(turn.messages[0].content.map((p: any) => p.filename ?? p.text))
      .toEqual(["inspect", "first.pdf", "second.pdf", "third.pdf", "legacy.pdf"])
  })

  it("uses the tightest attachment cap and counts the enclosing request separately", () => {
    const policy = { maxAttachmentBytes: 30 << 20 }
    expect(attachmentLimits(policy, { maxAttachmentBytes: 15_000 }, { maxAttachmentBytes: "12000" }))
      .toEqual({ maxRequestBytes: 50_000_000, maxAttachmentBytes: 12_000, maxInlineVideoBytes: 12_000 })
    expect(attachmentLimits(policy, { maxRequestBytes: 25 << 20 }))
      .toEqual({ maxRequestBytes: 25 << 20, maxAttachmentBytes: 25 << 20, maxInlineVideoBytes: 15 << 20 })
  })

  it("reserves host images, PDFs and videos together without charging old messages", () => {
    const part = (mediaType: string, data: Uint8Array) => ({
      type: "media", media: { mediaType, source: { type: "bytes", data } },
    })
    const image = part("image/png", new Uint8Array(10))
    const limits = attachmentLimits({ maxAttachmentBytes: 10 + pdf.length + mp4.length })
    const batch = [
      { role: "user", content: [image] },
      { role: "assistant", content: [] },
      { role: "user", content: [image, part(document.mediaType, pdf)] },
      { role: "user", content: [part(video.mediaType, mp4)] },
    ]
    const exact = event(batch)
    selectTurnVideos(exact, videoModel, limits, true, true)
    expect(exact.options?.[VIDEO_OPTION]).toBeDefined()
    const over = event(batch)
    expect(() => selectTurnVideos(over, videoModel, { ...limits, maxAttachmentBytes: limits.maxAttachmentBytes - 1 }, true, true))
      .toThrow("shared limit")
    expect(over.options).toBeUndefined()
    expect(over.messages).toBe(batch)
  })

  it("excludes a rejected attachment descriptor only for Cursor and only after local failure", async () => {
    const meta = { session: "s", message: "a", wire: videoModel, rejection: "Attachment too large" }
    const upload = { role: "user", id: "a", metadata: { [USER_ATTACHMENTS]: meta }, content: [] }
    const next = { role: "user", id: "b", content: [{ type: "text", text: "continue" }] }
    const rejected = MEDIA_REJECTION_PREFIX + meta.rejection
    for (const [provider, reason, drop] of [
      ["cursor", rejected, true], ["other", rejected, false], ["cursor", "network error", false],
    ] as const) {
      const turn = event([upload, next])
      turn.model.providerID = provider
      await leaveFailedMediaInHistory(turn, async () => [
        { type: "user", id: "a" },
        { type: "idle", outcome: "failed", error: { message: reason } },
        { type: "user", id: "b" },
      ])
      expect(turn.messages).toEqual(drop ? [next] : [upload, next])
    }
  })

  it("checks incoming files even when ordinary coding tools stay enabled", () => {
    const clip = { role: "user", id: "a", content: [{ type: "media", media: { mediaType: "video/mp4" } }] }
    const doc = { role: "user", id: "b", content: [{ type: "media", media: { mediaType: "application/pdf" } }] }
    const defaults = parseNativeMedia(undefined)!
    expect(() => scopeMediaRequest(event([clip]), defaults, pdfModel, true)).toThrow("native inline video")
    expect(() => scopeMediaRequest(event([doc]), defaults, "text-only", true)).toThrow("Native PDF input")
    expect(() => scopeMediaRequest(event([clip]), defaults, undefined, true)).toThrow("native inline video")
    const allowed = event([clip, doc])
    const tools = allowed.tools
    scopeMediaRequest(allowed, defaults, videoModel, true)
    expect(allowed.tools).toBe(tools)
    // A model switch on a later question must not reject the old attachment.
    const followup = event([clip, { role: "assistant", content: [] }, { role: "user", content: [{ type: "text", text: "next" }] }])
    scopeMediaRequest(followup, defaults, pdfModel, true)
    const continued = event([clip, { role: "assistant", content: [] }, { role: "tool", content: [] }])
    scopeMediaRequest(continued, defaults, pdfModel, true)
  })

  it("never repeats a locally refused generation on a subsequent ordinary turn", async () => {
    for (const kind of ["image", "video"]) {
      const request = { role: "user", id: "a", metadata: { [GENERATION_OPTION]: kind }, content: [{ type: "text", text: "lake" }] }
      const first = event([request])
      first.tools = {}
      let message = ""
      try { scopeMediaRequest(first, config, videoModel, true) } catch (error) { message = (error as Error).message }
      expect(message).toContain("cannot save")
      const next = { role: "user", id: "b", content: [{ type: "text", text: "plain question" }] }
      const later = event([request, next])
      await leaveFailedMediaInHistory(later, async () => [
        { type: "user", id: "a" }, { type: "idle", outcome: "failed", error: { message } }, { type: "user", id: "b" },
      ])
      scopeMediaRequest(later, config, videoModel, true)
      expect(later.options?.[GENERATION_OPTION]).toBeUndefined()
      expect(later.tools.shell).toBeDefined()
      expect(later.messages).toEqual([next])
    }
  })

  it("clears a refused Grok Build command after a provider switch without touching foreign attachments", async () => {
    const request = { role: "user", id: "a", metadata: { [GENERATION_OPTION]: "video" }, content: [{ type: "text", text: "lake" }] }
    const first = event([request])
    first.model.providerID = "other"
    let message = ""
    try { scopeMediaRequest(first, config, undefined, true) } catch (error) { message = (error as Error).message }
    expect(message).toContain("requires Grok Build")
    const clip = { role: "user", id: "file", content: [{ type: "media", media: { mediaType: "video/mp4" } }] }
    const next = { role: "user", id: "b", content: [{ type: "text", text: "plain question" }] }
    const later = event([request, clip, next])
    later.model.providerID = "other"
    await leaveFailedMediaInHistory(later, async () => [
      { type: "user", id: "a" }, { type: "user", id: "file" }, { type: "idle", outcome: "failed", error: { message } },
      { type: "user", id: "b" },
    ])
    scopeMediaRequest(later, config, undefined, true)
    expect(later.messages).toEqual([clip, next])
    expect(later.tools.shell).toBeDefined()
  })

  it("isolates rejected media from a later user turn but preserves pending attachments and a retry", async () => {
    const clip = { role: "user", id: "a", content: [{ type: "media", media: { mediaType: "video/mp4" } }] }
    const next = { role: "user", id: "b", content: [{ type: "text", text: "a new question" }] }
    // Record shapes as OpenCode 2.6.3 stores them for a local rejection and for a network failure.
    const rejected = { type: "idle", outcome: "failed", error: { type: "unknown",
      message: "This Cursor model cannot receive native inline video. Select an enabled Gemini model explicitly." } }
    const records = [{ type: "user", id: "a" }, rejected, { type: "user", id: "b" }]
    const actual = event([clip, next])
    await leaveFailedMediaInHistory(actual, async () => records)
    expect(actual.messages).toEqual([next])
    const transient = { type: "idle", outcome: "failed", error: { type: "provider.unknown",
      message: "Cursor API error (code=invalid_argument): Unable to reach the model provider" } }
    const remote = { type: "idle", outcome: "failed", error: { type: "provider.unknown",
      message: "Service unavailable during native generation, retry later" } }
    for (const failure of [transient, remote, { type: "idle", outcome: "failed" }]) {
      const kept = event([clip, next])
      await leaveFailedMediaInHistory(kept, async () => [records[0], failure, records[2]])
      expect(kept.messages).toEqual([clip, next])
    }
    const queued = event([clip, next])
    await leaveFailedMediaInHistory(queued, async () => [records[0], records[2]])
    expect(queued.messages).toEqual([clip, next])
    const retry = event([clip])
    await leaveFailedMediaInHistory(retry, async () => records)
    expect(retry.messages).toEqual([clip])
    const unproven = event([clip, next])
    await leaveFailedMediaInHistory(unproven, async () => { throw new Error("missing history") })
    expect(unproven.messages).toEqual([clip, next])
  })

  it("drops a clip that any local media validator rejected, so the next text turn can go out", async () => {
    const access = (id: string) => nativeAccess(config, id)
    const bad = [
      { mediaType: "video/mp4", source: { type: "bytes", data: Buffer.from("not an mp4 container") } },
      { mediaType: "video/mp4", source: { type: "uri", uri: "file:///clip.mp4" } },
      { mediaType: "video/avi", source: { type: "bytes", data: Buffer.from("avi") } },
    ]
    expect(access(videoModel).video).toBe(true)
    for (const media of bad) {
      const clip = { role: "user", id: "a", content: [{ type: "media", media }] }
      let message = ""
      try {
        const first = event([clip])
        scopeMediaRequest(first, config, videoModel, true)
        selectTurnVideos(first, videoModel)
      } catch (error) { message = (error as Error).message }
      expect(message).toStartWith(MEDIA_REJECTION_PREFIX)
      const next = { role: "user", id: "b", content: [{ type: "text", text: "plain question" }] }
      const later = event([clip, next])
      await leaveFailedMediaInHistory(later, async () => [
        { type: "user", id: "a" }, { type: "idle", outcome: "failed", error: { type: "unknown", message } }, { type: "user", id: "b" },
      ])
      expect(later.messages).toEqual([next])
      scopeMediaRequest(later, config, videoModel, true)
      selectTurnVideos(later, videoModel)
    }
  })

  it("respects explicit video grants without adding models or broadening defaults", () => {
    const configured = parseNativeMedia({ pdfModels: [], videoModels: ["future-video"], generatedVideo: false, imagePaths: false })
    expect(nativeAccess(configured, "future-video").video).toBe(true)
    expect(nativeAccess(configured, videoModel).video).toBe(false)
    const models = [pdfModel, videoModel].map(id => ({ id, displayName: id, supportsAgent: true, variants: [] }))
    const plain = Object.values(modelsToCatalogModelMap(models))
    const enabled = Object.values(modelsToCatalogModelMap(models, config))
    expect(enabled.map(m => m.id)).toEqual(plain.map(m => m.id))
    expect(plain.some(m => m.capabilities.input.some(k => k === "pdf" || k === "video"))).toBe(false)
    expect(enabled.find(m => m.modelID === videoModel)?.capabilities.input).toContain("video")
    const doc = enabled.find(m => m.modelID === pdfModel)
    expect(doc?.capabilities.input).toContain("pdf")
    expect(doc?.capabilities.input).not.toContain("video")
    expect(() => nativeSelection([{ role: "user", content: [video] }], nativeAccess(config, pdfModel))).toThrow()
    expect(() => nativeSelection([{ role: "user", content: [document] }], nativeAccess(undefined, pdfModel))).toThrow()
  })

  it("restores ordered original files after metadata-free ai-sdk lowering, scoped to the same request", () => {
    const part = { type: "media", filename: "a.mp4", media: { mediaType: video.mediaType,
      source: { type: "base64", data: mp4.toString("base64") } } }
    const original = [{ role: "user", content: [{ type: "text", text: "when?" }, part] }]
    const e = event(original)
    scopeMediaRequest(e, config, videoModel, false)
    selectTurnVideos(e, videoModel)
    expect(Object.keys(e.tools)).toEqual(["read"])
    expect(original[0]!.content[1]).toBe(part)
    expect(JSON.stringify(e.messages)).not.toContain(mp4.toString("base64"))
    const input = { prompt: e.messages, providerOptions: { cursor: JSON.parse(JSON.stringify(e.options)) } }
    const result = restoreSelectedVideos(input, videoModel, config)
    expect(result.providerOptions?.cursor?.[VIDEO_OPTION]).toBeUndefined()
    expect(result.prompt[0]?.content[1]).toMatchObject({ type: "file", mediaType: video.mediaType })
    expect(Buffer.from(nativeSelection(result.prompt, access).videos[0]!.data)).toEqual(mp4)
    expect(() => restoreSelectedVideos(input, pdfModel, config)).toThrow()
    expect(() => restoreSelectedVideos({ prompt: e.messages }, videoModel, config)).toThrow("dropped")
    expect(() => restoreSelectedVideos({ ...input, prompt: [] }, videoModel, config)).toThrow()
    expect(() => scopeMediaRequest(event(original), config, pdfModel, true)).toThrow()
    const other = event(original)
    other.model.providerID = "elsewhere"
    selectTurnVideos(other, videoModel)
    expect(other.messages).toBe(original)
    expect(other.options).toBeUndefined()
  })

  it("never fetches URLs, converts containers or adopts detached tool PDFs as fresh attachments", () => {
    for (const data of [new URL("https://example.invalid/a.pdf"), "file:///a.pdf", mp4, "AA===="]) {
      expect(() => readPdfPart({ ...document, data }, 100)).toThrow()
    }
    expect(() => readPdfPart(document, pdf.length - 1)).toThrow()
    expect(() => readVideoPart({ ...video, data: mp4.subarray(0, -1) }, MAX_INLINE_VIDEO_BYTES)).toThrow()
    expect(() => readVideoPart({ ...video, data: new Uint8Array(MAX_INLINE_VIDEO_BYTES + 1) }, Infinity)).toThrow()
    expect(() => nativeSelection([{ role: "user", content: Array(6).fill(video) }], access)).toThrow()
    const caption: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [
      { type: "text", text: "Attached media from tool result:" }, document,
    ] }]
    expect(nativeSelection(caption, access).bytes).toBe(0)
  })

  it("keeps command restrictions through host reminders and drops them on a later ordinary user request", () => {
    const e = event([{ role: "user", metadata: { [GENERATION_OPTION]: "video" }, content: [{ type: "text", text: "lake" }] },
      { role: "assistant", content: [] }, { role: "tool", content: [] },
      { role: "user", content: [{ type: "text", text: "<system-reminder>note</system-reminder>" }] }])
    scopeMediaRequest(e, config, videoModel, true)
    expect(e.options?.[GENERATION_OPTION]).toBe("video")
    expect(Object.keys(e.tools)).toEqual(["read", CURSOR_ARTIFACT_SAVE_TOOL])
    const next = event([...e.messages, { role: "user", content: [{ type: "text", text: "code" }] }])
    scopeMediaRequest(next, config, videoModel, true)
    expect(next.tools.shell).toBeDefined()
    const tools = Object.entries(next.tools).map(([name, def]) => ({ name, description: def.description }))
    expect(modelToolAliases(tools).advertisedTools.map(t => t.name)).toEqual(["read", "shell", "other"])
    expect(videoTask({ subagent_type: "watchVideo" }, undefined)).toBe(true)
    for (const type of ["watch_video", "media_review"]) {
      const task = parseDisplayToolCall("video", { task_tool_call: {
        args: { description: "watch", prompt: "inspect", subagent_type: { [type]: {} } },
      } })
      expect(task?.bridgeable).toBe(false)
    }
    expect(videoTask({}, { task_tool_call: { args: { subagent_type: { media_review: {} } } } })).toBe(true)
    expect(videoTask({ subagent_type: "general" }, undefined)).toBe(false)
  })
})

describe("managed native binary writes", () => {
  const projectDir = path.resolve("provider-cache")
  function attempt(data: Buffer, name: string) {
    const target = path.join(projectDir, name)
    const session = { openCodeSessionId: "s", displayToolCalls: new Map<string, Record<string, unknown>>(),
      nativeMedia: nativeRunMedia(access, documentSelection, undefined) }
    const facts = collectBinaryWriteFacts({ data, requestedPath: target, workspaceRoot: path.resolve("workspace"),
      projectDir, step: { state: "absent" }, correlatedCall: false, openGenerations: 0, writeArrival: 1, history: undefined })
    return { session, facts, projectDir, path: target, data, permitted: true }
  }

  it("requires an exact pending input, safe name and allowed host scope", () => {
    const input = attempt(pdf, "uploads/a_ab12.pdf")
    expect(planNativeArtifact(input)).toMatchObject({ kind: "save-artifact", mime: "application/pdf", documentIndex: 0 })
    expect(planNativeArtifact({ ...input, permitted: false })?.kind).toBe("refuse")
    expect(planNativeArtifact({ ...input, blocked: "denied" })?.kind).toBe("refuse")
    expect(planNativeArtifact(attempt(pdf, "assets/a.pdf"))?.kind).toBe("refuse")
    expect(planNativeArtifact(attempt(pdf, "uploads/b.pdf"))?.kind).toBe("refuse")
    expect(planNativeArtifact(attempt(Buffer.concat([pdf, pdf]), "uploads/a.pdf"))?.kind).toBe("refuse")
    input.session.nativeMedia.documents.length = 0
    expect(planNativeArtifact(input)?.kind).toBe("refuse")
  })

  it("requires a unique, current GenerateVideo name and rejects echoes, reuse and unrelated steps", () => {
    const input = attempt(mp4, "assets/a.mp4")
    const calls = input.session.displayToolCalls
    expect(planNativeArtifact(input)?.kind).toBe("refuse")
    const call = decodeMessageSparse("ToolCall", vector("videoCall"))
    calls.set("first", call)
    expect(planNativeArtifact(input)).toMatchObject({ kind: "save-artifact", videoCallId: "first" })
    expect(planNativeArtifact({ ...input, callId: "unknown" })?.kind).toBe("refuse")
    calls.set("second", call)
    expect(planNativeArtifact(input)?.kind).toBe("refuse")
    calls.delete("second")
    input.session.nativeMedia.claimedVideos.add("first")
    expect(planNativeArtifact(input)?.kind).toBe("refuse")
    input.session.nativeMedia.claimedVideos.clear()
    input.session.nativeMedia.videos = new Set([imageContentHash(mp4)])
    expect(planNativeArtifact(input)?.kind).toBe("refuse")
    input.session.nativeMedia.videos = new Set()
    input.facts.evidence.step = "edit"
    expect(planNativeArtifact(input)?.kind).toBe("refuse")
  })
})
