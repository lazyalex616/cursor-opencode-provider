import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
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
import { selectTurnVideos } from "../src/opencode2/native-video.js"
import type { SessionContext } from "../src/opencode2/types.js"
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
const config = parseNativeMedia({ pdfModels: [pdfModel, videoModel], videoModels: [videoModel, pdfModel],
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
    // The Gemini guard holds for patterns too.
    expect(parseNativeMedia({ videoModels: ["gpt-*", "gemini-*"] })?.videoModels).toEqual(["gemini-*"])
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

  it("detects an inline-video checkpoint without flagging stored paths, PDFs or incomplete graphs", () => {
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

describe("request-local native media", () => {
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
    for (const failure of [transient, { type: "idle", outcome: "failed" }]) {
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

  it("requires model selection, ignores non-Gemini video grants and adds no models", () => {
    expect(parseNativeMedia({ pdfModels: [], videoModels: [pdfModel], generatedVideo: false, imagePaths: false })).toBeUndefined()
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
