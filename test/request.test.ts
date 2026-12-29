import { describe, it, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { buildRunRequest, buildHeartbeat, buildExecHeartbeat } from "../src/protocol/request.js"
import { buildLiveRequestContext } from "../src/protocol/tools.js"
import { SYSTEM_INSTRUCTIONS_RULE_PATH, systemInstructionsRule } from "../src/context/build.js"
import { decodeMessage, decodeMessageSparse, encodeMessage, getMessageTypes } from "../src/protocol/messages.js"
import { readAllFields } from "../src/protocol/struct.js"
import { withTempHostCache } from "./host-cache.js"
import { nativeAccess, nativeSelection, parseNativeMedia } from "../src/native-media.js"
import { encodedVideoHashes, videoReceipt } from "../src/protocol/video-receipt.js"
import { imageContentHash } from "../src/image-bytes.js"
import protobuf from "protobufjs"

const vendorRunRequest: {
  descriptor: string
  booleanWireVectors: Array<{ hex: string; value: boolean }>
} = JSON.parse(readFileSync(new URL("./fixtures/cursor-agent-run-request.vendor.json", import.meta.url), "utf8"))

describe("buildRunRequest", () => {
  it("checks the encoded video bytes, FPS and the exact returned user turn", () => {
    const clip = { filename: "v.mp4", mimeType: "video/mp4" as const, data: Buffer.from("original"), fps: 2 }
    const clips = [clip, { ...clip, data: Buffer.from("second") }]
    const request = buildRunRequest({ modelId: "gemini-4-neon", text: "look", conversationId: "c", messageId: "m",
      selection: { videos: clips, documents: [], bytes: 14 } })
    const hashes = encodedVideoHashes(request, clips)
    expect(hashes).toHaveLength(2)
    expect(encodedVideoHashes(request, [clips[1]!, clip])).toEqual([])
    expect(encodedVideoHashes(request, [{ ...clip, fps: 3 }, clips[1]!])).toEqual([])
    expect(encodedVideoHashes(request, [clip])).toEqual([])
    const field = (id: number, bytes: Uint8Array | string) =>
      protobuf.Writer.create().uint32(id * 8 + 2).bytes(Buffer.from(bytes)).finish()
    const cat = Buffer.concat
    const checkpoint = field(8, "turn")
    const blobs = new Map<string, Uint8Array>([
      ["turn", field(1, field(1, "user"))],
      ["user", cat([field(2, "m"), field(3, cat([field(23, field(1, "video")), field(23, field(8, "second"))]))])],
      ["video", clip.data],
    ])
    const get = (id: Uint8Array) => blobs.get(Buffer.from(id).toString())
    expect(videoReceipt(checkpoint, "m", hashes, get)).toBe(true)
    expect(videoReceipt(checkpoint, "other", hashes, get)).toBe(false)
    expect(videoReceipt(checkpoint, "m", hashes.slice().reverse(), get)).toBe(false)
    expect(videoReceipt(cat([checkpoint, field(8, "other")]), "m", hashes, get)).toBe(false)
    const own = new Map(["note", "steer"].map(id => [id, imageContentHash(Buffer.from("text-" + id))]))
    const later = (id: string) => {
      blobs.set(id, field(1, field(1, "message-" + id)))
      blobs.set("message-" + id, cat([field(1, "text-" + id), field(2, id)]))
      return field(8, id)
    }
    const followed = cat([checkpoint, later("note"), later("steer")])
    expect(videoReceipt(followed, "m", hashes, get, own)).toBe(true)
    expect(videoReceipt(followed, "m", hashes, get)).toBe(false)
    expect(videoReceipt(cat([checkpoint, later("other"), later("steer")]), "m", hashes, get, own)).toBe(false)
    expect(videoReceipt(cat([followed, later("steer")]), "m", hashes, get, own)).toBe(false)
    expect(videoReceipt(cat([followed, field(8, "missing")]), "m", hashes, get, own)).toBe(false)
    // CLI 2.0.31: turn oneof is agent #1 or shell #2; agent.user_message_id is #10.
    const agent = (id: string) => field(1, cat([field(1, "message-steer"), field(10, id)]))
    const shell = field(2, field(1, "command"))
    for (const turn of [cat([agent("steer"), shell]), cat([shell, agent("steer")]), shell,
      field(1, Uint8Array.of(0xff)), field(1, cat([field(1, "message-steer"), field(1, "message-steer")])),
      field(1, cat([field(1, "message-steer"), field(10, "steer"), field(10, "steer")])), agent("foreign")]) {
      blobs.set("steer", turn)
      expect(videoReceipt(followed, "m", hashes, get, own)).toBe(false)
    }
    blobs.set("steer", agent("steer"))
    const note = blobs.get("message-note")!
    for (const invalid of [field(2, "note"), cat([field(1, "changed"), field(2, "note")]),
      cat([note, field(1, "text-note")]), cat([note, field(3, field(23, field(8, "another video")))])]) {
      blobs.set("message-note", invalid)
      expect(videoReceipt(followed, "m", hashes, get, own)).toBe(false)
    }
    // UserMessage.turn_steer and timestamps: #24, #25, #26 and #1003, #1004.
    blobs.set("message-note", cat([note, Buffer.from("c00101c80101d00102d83e01e03e02", "hex")]))
    expect(videoReceipt(followed, "m", hashes, get, own)).toBe(true)
    blobs.set("video", Buffer.from("changed"))
    expect(videoReceipt(followed, "m", hashes, get, own)).toBe(false)
    expect(videoReceipt(checkpoint, "m", hashes, get)).toBe(false)
    blobs.delete("video")
    expect(videoReceipt(checkpoint, "m", hashes, get)).toBe(false)
  })

  it("checks every video reference, including inline blobs, against the original bytes", () => {
    const field = (id: number, data: Uint8Array | string) => protobuf.Writer.create().uint32(id * 8 + 2).bytes(Buffer.from(data)).finish()
    const hash = imageContentHash(Buffer.from("clip"))
    const verify = (video: Uint8Array, stored?: string) => {
      const message = Buffer.concat([field(2, "m"), field(3, field(23, video))])
      const checkpoint = field(8, field(1, field(1, message)))
      return videoReceipt(checkpoint, "m", [hash], id => Buffer.from(id).toString() === "id" && stored ? Buffer.from(stored) : undefined)
    }
    const inline = field(9, Buffer.concat([field(1, "id"), field(2, "clip")]))
    expect(verify(inline)).toBe(true)
    expect(verify(inline, "clip")).toBe(true)
    expect(verify(inline, "different")).toBe(false)
    expect(verify(field(9, field(1, "id")), "clip")).toBe(true)
    expect(verify(field(9, field(2, "clip")))).toBe(false)
    expect(verify(field(9, Buffer.concat([field(1, "id"), field(2, "clip"), field(2, "clip")])))).toBe(false)
    expect(verify(field(1, "clip"))).toBe(true)
    for (const tag of [1, 8, 9, 11, 13]) {
      expect(verify(Buffer.concat([field(8, "clip"), field(tag, "other")]))).toBe(false)
    }
  })

  it("requires the exact later tool attachment before accepting an earlier receipt", () => {
    const field = (id: number, data: Uint8Array | string) => protobuf.Writer.create().uint32(id * 8 + 2).bytes(Buffer.from(data)).finish()
    const turn = (id: string, video: string) => field(8, field(1, field(1, Buffer.concat([
      field(2, id), field(3, field(23, field(8, video))),
    ]))))
    const first = turn("first", "one")
    const second = turn("second", "two")
    const hashes = [imageContentHash(Buffer.from("one"))]
    const later = new Map([["second", imageContentHash(Buffer.from("two"))]])
    const check = (...turns: Uint8Array[]) => videoReceipt(Buffer.concat([first, ...turns]), "first", hashes, () => undefined, undefined, later)
    expect(check(second)).toBe(true)
    expect(check(turn("unknown", "two"))).toBe(false)
    expect(check(turn("second", "replaced"))).toBe(false)
    expect(check(second, second)).toBe(false)
    expect(check(field(8, new Uint8Array(32)))).toBe(false)
  })

  it("sends Grok Build SelectedVideo field 4 only on request, preserving both original clips", () => {
    const modelId = "gemini-4-neon"
    const shape = JSON.parse(readFileSync(new URL("./fixtures/grok-build-media.vendor.json", import.meta.url), "utf8")).mp4Shape
    const data = Buffer.from(shape, "hex")
    const file = { type: "file", filename: "clip.mp4", mediaType: "video/mp4", data } as const
    const encode = (videoFps?: unknown) => {
      const config = parseNativeMedia({ videoFps })!
      const selection = nativeSelection([{ role: "user", content: [file, file] }], nativeAccess(config, modelId), undefined, config.videoFps)
      return buildRunRequest({ modelId, text: "look", conversationId: "video", selection })
    }
    for (const fps of [undefined, 0.25, 2.5, 20]) {
      const selected = [1, 2, 1, 1, 3].reduce<Uint8Array>((bytes, fn) =>
        readAllFields(bytes).find(field => field.fn === fn)!.bytes!, encode(fps))
      const videos = readAllFields(selected).filter(field => field.fn === 23)
      expect(videos.length).toBe(2)
      for (const video of videos) {
        const bytes = Buffer.from(video.bytes!)
        expect(bytes.includes(data)).toBe(true)
        const decoded = decodeMessageSparse<{ fps?: number }>("SelectedVideo", bytes)
        expect(decoded.fps).toBe(fps)
        if (fps === undefined) continue
        // Vendor descriptor declares optional float #4, wire type 5.
        const tag = Buffer.alloc(5)
        tag[0] = 0x25
        tag.writeFloatLE(fps, 1)
        expect(bytes.includes(tag)).toBe(true)
      }
    }
    for (const fps of [0, 0.249, 20.1, Infinity, NaN, "1", true]) expect(() => encode(fps)).toThrow("videoFps")
  })

  it("matches the independent Cursor CLI descriptor for removed field 10 and optional boolean field 12", () => {
    const [name, ...declarations] = vendorRunRequest.descriptor.split("|")
    expect(name).toBe("AgentRunRequest")
    const fields = declarations.map(declaration => declaration.split(" "))
    expect(fields.some(([number]) => number === "10")).toBe(false)
    const exclusion = fields.find(([number]) => number === "12")
    expect(exclusion).toEqual(["12", "exclude_workspace_context", "8?"])

    const type = getMessageTypes().lookupType(name!)
    expect(type.fieldsById[10]).toBeUndefined()
    expect(type.fieldsById[12]).toMatchObject({ name: "exclude_workspace_context", type: "bool" })
  })

  it.each(vendorRunRequest.booleanWireVectors)("matches vendor-derived field 12 wire bytes $hex", ({ hex, value }) => {
    const wire = Buffer.from(hex, "hex")
    expect(readAllFields(wire)).toMatchObject([{ fn: 12, wt: 0, varint: Number(value) }])
    expect(decodeMessageSparse<{ exclude_workspace_context: boolean }>("AgentRunRequest", wire)).toEqual({ exclude_workspace_context: value })
    expect(Buffer.from(encodeMessage("AgentRunRequest", { exclude_workspace_context: value })).toString("hex")).toBe(hex)
  })

  it("produces a valid protobuf message", () => {
    const data = buildRunRequest({
      text: "Hello",
      modelId: "test-model",
      conversationId: "conv-1",
    })

    // Should be non-empty valid bytes
    expect(data.length).toBeGreaterThan(10)

    // Decode and verify
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    expect(decoded.run_request).toBeDefined()
    const rr = decoded.run_request
    expect(rr.conversation_id).toBe("conv-1")
    expect(rr.action?.user_message_action?.user_message?.text).toBe("Hello")
    // The provider sends the concrete model id, never Cursor's "default" Auto.
    expect(rr.requested_model?.model_id).toBe("test-model")
  })

  it.each(["fresh", "followup", "resume"] as const)("omits retired field 10 and unused workspace-exclusion field 12 in a %s Run", action => {
    const data = buildRunRequest({
      text: "Hello",
      modelId: "test-model",
      conversationId: "conv-fields",
      messageId: "message-fields",
      ...(action === "fresh" ? {} : { conversationState: Uint8Array.of(10, 1, 120) }),
      ...(action === "resume" ? { action: "resume" as const } : {}),
    })

    // Inspect raw fields independently of the hand-written AgentRunRequest schema.
    const runRequest = readAllFields(data).find((field) => field.fn === 1)?.bytes
    expect(runRequest).toBeDefined()
    const fieldNumbers = readAllFields(runRequest!).map((field) => field.fn)
    expect(fieldNumbers).not.toContain(10)
    expect(fieldNumbers).not.toContain(12)
  })

  it("sends the Cursor mode as UserMessage.mode (field 4, agent.v1.AgentMode)", () => {
    const userMessageFields = (data: Uint8Array) => {
      const field = (bytes: Uint8Array, fn: number) => readAllFields(bytes).find((f) => f.fn === fn)?.bytes
      // AgentClientMessage.run_request → action → user_message_action → user_message
      const userMessage = field(field(field(field(data, 1)!, 2)!, 1)!, 1)
      expect(userMessage).toBeDefined()
      return readAllFields(userMessage!)
    }
    const plan = userMessageFields(buildRunRequest({
      text: "Plan it",
      modelId: "test-model",
      conversationId: "conv-mode",
      mode: 3,
    }))
    expect(plan.find((f) => f.fn === 4)).toMatchObject({ wt: 0, varint: 3 })

    const unset = userMessageFields(buildRunRequest({
      text: "Hello",
      modelId: "test-model",
      conversationId: "conv-mode",
    }))
    expect(unset.some((f) => f.fn === 4)).toBe(false)
  })

  it("encodes image attachments in the live user selected context", () => {
    const data = buildRunRequest({
      text: "Describe this",
      images: [{
        data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
        filename: "sample.png",
        mimeType: "image/png",
      }],
      modelId: "vision-model",
      conversationId: "conv-image",
    })
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    const image = decoded.run_request.action.user_message_action.user_message
      .selected_context.selected_images[0]
    expect(Array.from(image.data)).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(image.path).toBe("sample.png")
    expect(image.mime_type).toBe("image/png")
    expect(image.uuid).toBeTruthy()
  })

  it("does not populate selected_subagent_models from the available-model catalog", () => {
    const data = buildRunRequest({
      text: "Hello",
      modelId: "test-model",
      conversationId: "conv-no-subagent-selection",
    })
    const runRequest = readAllFields(data).find((field) => field.fn === 1)?.bytes
    expect(runRequest).toBeDefined()
    expect(readAllFields(runRequest!).some((field) => field.fn === 14)).toBe(false)
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    expect(decoded.run_request.selected_subagent_models ?? []).toHaveLength(0)
  })

  it("sends conversation_group_id + run_id (CLI parity: run-agent.tsx headless.ts)", () => {
    const data = buildRunRequest({
      text: "Hello",
      modelId: "test-model",
      conversationId: "conv-after-rebase",
      conversationGroupId: "stable-session-group",
      messageId: "msg-request-42",
    })
    const runRequest = readAllFields(data).find((field) => field.fn === 1)?.bytes
    expect(runRequest).toBeDefined()
    expect(readAllFields(runRequest!).some((field) => field.fn === 16)).toBe(true)
    expect(readAllFields(runRequest!).some((field) => field.fn === 25)).toBe(true)
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    expect(decoded.run_request.conversation_id).toBe("conv-after-rebase")
    expect(decoded.run_request.conversation_group_id).toBe("stable-session-group")
    expect(decoded.run_request.run_id).toBe("msg-request-42")
  })

  it("falls back to the conversation id when no group is supplied", () => {
    const data = buildRunRequest({
      text: "Hello",
      modelId: "test-model",
      conversationId: "standalone-conversation",
    })
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    expect(decoded.run_request.conversation_group_id).toBe("standalone-conversation")
  })

  it("does not populate AgentRunRequest #4 mcp_tools", () => {
    const data = buildRunRequest({
      text: "hi",
      modelId: "claude-opus-4-8",
      conversationId: "conv-tools",
      tools: [
        { name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
        { name: "grep", description: "Search", inputSchema: { type: "object" } },
      ],
    })
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    expect(decoded.run_request.mcp_tools?.mcp_tools ?? []).toHaveLength(0)
  })

  it("advertises slim tool names on LIVE request_context, not #7 or fs descriptors", () => withTempHostCache(async () => {
    const tools = [
      { name: "read", description: "Read", inputSchema: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] } },
      { name: "bash", description: "Shell", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    ]
    const data = buildRunRequest({
      text: "hi",
      modelId: "m",
      conversationId: "c",
      tools,
      requestContext: buildLiveRequestContext(tools),
    })
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    const rc = decoded.run_request.action.user_message_action.request_context
    expect(rc).toBeDefined()
    expect(rc.web_search_enabled).toBe(false)
    expect(rc.web_fetch_enabled).toBe(false)
    expect(rc.tools ?? []).toHaveLength(0)
    expect(decoded.run_request.mcp_tools?.mcp_tools ?? []).toHaveLength(0)
    const fsOpts = rc.mcp_file_system_options
    expect(fsOpts.enabled).toBe(true)
    expect(fsOpts.mcp_descriptors ?? []).toHaveLength(0)
    const metaTools = rc.mcp_meta_tool_options.mcp_descriptors[0].tools
    expect(metaTools).toHaveLength(2)
    expect(metaTools.map((tool: { tool_name: string }) => tool.tool_name)).toEqual([
      "read",
      "bash",
    ])
    const metaBytes = encodeMessage("RequestContext", buildLiveRequestContext(tools))
    const metaOpts = readAllFields(metaBytes).find((field) => field.fn === 34)?.bytes
    const descriptor = readAllFields(metaOpts!).find((field) => field.fn === 2)?.bytes
    const tool = readAllFields(descriptor!).find((field) => field.fn === 5)?.bytes
    expect(readAllFields(tool!).map((field) => field.fn)).toEqual([1])
  }))

  it("splits LIVE mcp_meta descriptors by real MCP server", () => withTempHostCache(async () => {
    const tools = [
      { name: "read", description: "Read", inputSchema: { type: "object" } },
      {
        name: "github_create_pull_request",
        description: "Open a PR",
        inputSchema: { type: "object" },
      },
      { name: "brave_web_search", description: "Search", inputSchema: { type: "object" } },
    ]
    const requestContext = buildLiveRequestContext(tools, "opencode", ["github", "brave"])
    const data = buildRunRequest({
      text: "hi",
      modelId: "m",
      conversationId: "c-split",
      tools,
      requestContext,
    })
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    const rc = decoded.run_request.action.user_message_action.request_context
    expect(rc.tools ?? []).toHaveLength(0)
    expect(rc.mcp_file_system_options.mcp_descriptors ?? []).toHaveLength(0)
    const descriptors = rc.mcp_meta_tool_options.mcp_descriptors
    expect(descriptors.map((d: any) => d.server_identifier)).toEqual([
      "opencode",
      "github",
      "brave",
    ])
    expect(descriptors[1].tools[0].tool_name).toBe("create_pull_request")
    expect(rc.mcp_meta_tool_options.mcp_descriptors).toHaveLength(3)
  }))

  it("sends an empty mcp_tools list when no tools are given", () => {
    const data = buildRunRequest({ text: "hi", modelId: "m", conversationId: "c" })
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    expect(decoded.run_request.mcp_tools?.mcp_tools ?? []).toHaveLength(0)
    expect(decoded.run_request.action.user_message_action.request_context?.tools ?? []).toHaveLength(0)
  })

  it("includes parameter values and max mode when provided", () => {
    const data = buildRunRequest({
      text: "Hi",
      modelId: "test-model",
      conversationId: "conv-2",
      maxMode: true,
      parameterValues: [
        { id: "effort", value: "high" },
        { id: "thinking", value: "true" },
      ],
    })

    const decoded = decodeMessage<any>("AgentClientMessage", data)
    const params = decoded.run_request.requested_model?.parameters
    expect(params).toHaveLength(2)
    expect(params[0].id).toBe("effort")
    expect(params[0].value).toBe("high")
    expect(decoded.run_request.requested_model?.max_mode).toBe(true)
  })

  it("delivers system context as a global rule, not custom_system_prompt or a seeded system message", () => {
    const data = buildRunRequest({
      text: "Hi",
      modelId: "test-model",
      conversationId: "conv-3",
      requestContext: { rules: [systemInstructionsRule("You are a helpful assistant.")] },
    })

    const decoded = decodeMessage<any>("AgentClientMessage", data)
    // The internal --system-prompt field must NOT be used — the server rejects
    // it for non-Anysphere accounts (`unknown option '--system-prompt'`).
    expect(decoded.run_request.custom_system_prompt || "").toBe("")
    // Cursor does not follow a client-seeded `system` root message.
    const cs = decodeMessage<any>(
      "ConversationStateStructure",
      decoded.run_request.conversation_state,
    )
    expect(cs.root_prompt_messages_json ?? []).toEqual([])
    const rules = decoded.run_request.action.user_message_action.request_context.rules
    expect(rules).toEqual([{
      full_path: SYSTEM_INSTRUCTIONS_RULE_PATH,
      content: "You are a helpful assistant.",
      type: { global: {} },
    }])
  })

  it("generates a unique message_id each call", () => {
    const a = buildRunRequest({ text: "A", modelId: "m", conversationId: "c" })
    const b = buildRunRequest({ text: "B", modelId: "m", conversationId: "c" })
    const decA = decodeMessage<any>("AgentClientMessage", a)
    const decB = decodeMessage<any>("AgentClientMessage", b)
    const idA = decA.run_request.action.user_message_action.user_message.message_id
    const idB = decB.run_request.action.user_message_action.user_message.message_id
    expect(idA).not.toBe(idB)
  })

  it("sends live user text only (CLI-style; no client history replay)", () => {
    const data = buildRunRequest({
      text: "What next?",
      modelId: "m",
      conversationId: "conv-hist",
    })
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    expect(decoded.run_request.action.user_message_action.user_message.text).toBe(
      "What next?",
    )
    const cs = decodeMessage<any>(
      "ConversationStateStructure",
      decoded.run_request.conversation_state,
    )
    // Prior turns live server-side by conversation_id; no seeded system entry.
    expect(cs.root_prompt_messages_json ?? []).toEqual([])
    expect(cs.turns ?? []).toHaveLength(0)
  })

  it("omits root_prompt and turns when there is no system prompt", () => {
    const data = buildRunRequest({
      text: "Current",
      modelId: "m",
      conversationId: "c",
    })
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    const cs = decodeMessage<any>(
      "ConversationStateStructure",
      decoded.run_request.conversation_state,
    )
    expect(cs.root_prompt_messages_json ?? []).toHaveLength(0)
    expect(cs.turns ?? []).toHaveLength(0)
    expect(decoded.run_request.action.user_message_action.user_message.text).toBe(
      "Current",
    )
  })
})

describe("buildHeartbeat", () => {
  it("produces an empty client_heartbeat message", () => {
    const data = buildHeartbeat()
    expect(data.length).toBeGreaterThan(0)
    const decoded = decodeMessage<any>("AgentClientMessage", data)
    expect(decoded.client_heartbeat).toBeDefined()
  })
})

describe("buildExecHeartbeat", () => {
  // Expected bytes are derived by hand from Cursor CLI's own schema, not from
  // src/protocol/messages.ts: agent.proto has AgentClientMessage
  // `exec_client_control_message = 5`, ExecClientControlMessage `heartbeat = 3`
  // and ExecClientHeartbeat `uint32 id = 1`. The CLI sends
  // `{ case: "heartbeat", value: { id: <exec id> } }` every 3000 ms for each
  // exec it is running (decompiled CLI 2026.09.28). proto3 leaves a zero id out.
  it.each([
    [0, "2a021a00"],
    [7, "2a041a020807"],
    [300, "2a051a0308ac02"],
  ])("encodes exec id %d as the CLI's wire bytes", (execId, hex) => {
    expect(Buffer.from(buildExecHeartbeat(execId)).toString("hex")).toBe(hex)
  })
})
