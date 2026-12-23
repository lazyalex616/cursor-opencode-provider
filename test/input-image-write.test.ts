import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { collect } from "./stream-collector.js"
import { getHostCacheDirOverride, opencodeProjectDir, setHostCacheDirOverride } from "../src/context/paths.js"
import { executeCursorArtifactSave, executeCursorImageSave, IMAGE_PERMISSION_DENIED_PREFIX } from "../src/image-save.js"
import { ARTIFACT_DESCRIPTION, CURSOR_ARTIFACT_SAVE_TOOL, nativeRunMedia, uploadKey } from "../src/native-output.js"
import { cursorImageSaveTool } from "../src/image-save-tool.js"
import { imageContentHash } from "../src/image-input.js"
import {
  clearPendingCursorImages,
  discardPendingCursorImage,
  imageSaveReceiptCount,
  MAX_RETAINED_IMAGE_BYTES,
  MAX_STAGED_IMAGE_BYTES,
  pendingCursorImageCount,
  stageCursorArtifact,
  stageCursorImage,
  takePendingCursorImage,
} from "../src/image-staging.js"
import {
  echoGuardFor,
  MAX_ECHO_GUARDS_PER_SESSION,
  recordUnsavedEcho,
  releaseEchoGuard,
  resetEchoGuardsForTests,
} from "../src/echo-guard.js"
import { unverifiedWriteReason } from "../src/write-dispatch.js"
import {
  attachSessionHeartbeat,
  deliverContinuationResults,
  releaseHostNoteInjectionsForTests,
  pump,
  pumpWithRecovery,
  refreshHeldSessionToolCatalog,
  resetTurnStateForTests,
  settleRunSavesForTests,
} from "../src/language-model.js"
import { resetToolRequestsListedSeenForTests } from "../src/parallel-step.js"
import { CURSOR_IMAGE_SAVE_TOOL } from "../src/protocol/generate-image.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import {
  heldHistoryImageHashes,
  noteHistoryImagesSent,
  resetHeldHistoryImagesForTests,
  runHasHistoryImage,
  runHistoryImages,
} from "../src/protocol/sent-history-images.js"
import { toolsToDescriptors } from "../src/protocol/tools.js"
import { historyCoverage } from "../src/replay-safety.js"
import { sessionManager, type Frame } from "../src/session.js"
import { CursorRunInterruptedError, frameArrival, recordFrameArrivalForTests } from "../src/transport/connect.js"
import { sessionFixture } from "./session-fixture.js"

const HOST_SESSION = "ses_input_image"
const PNG_A = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1)
const PNG_B = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2)

const tempDirs: string[] = []
let previousCache: string | undefined
let cacheOverridden = false
/** This test's workspace; Cursor's copies name its managed assets folder exactly. */
let currentWorkspace = ""
const currentAssets = () => path.join(opencodeProjectDir(currentWorkspace), "assets")

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-input-image-"))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  // Staged images are process-wide; start from none even if an earlier file left one.
  clearPendingCursorImages()
  previousCache = getHostCacheDirOverride()
  setHostCacheDirOverride(tempDir())
  cacheOverridden = true
  currentWorkspace = tempDir()
})

afterEach(async () => {
  await settleRunSavesForTests()
  sessionManager.dispose()
  clearPendingCursorImages()
  resetToolRequestsListedSeenForTests()
  resetTurnStateForTests()
  resetHeldHistoryImagesForTests()
  resetEchoGuardsForTests()
  if (cacheOverridden) setHostCacheDirOverride(previousCache)
  cacheOverridden = false
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** A host context for this provider's own saver, as the session's host runs it. */
const saverContext = (workspace: string, ask: (request: { permission: string; patterns: string[] }) => Promise<void> = async () => {}) => ({
  worktree: workspace, directory: workspace, sessionID: HOST_SESSION, ask,
})

function frame(message: Record<string, unknown>): Frame {
  return { flags: 0, payload: encodeMessage("AgentServerMessage", message) }
}

const ended = () => frame({ interaction_update: { turn_ended: {} } })
const checkpoint = (bytes: Uint8Array) => frame({ conversation_checkpoint_update: bytes })
const completed = (call_id: string) => frame({ interaction_update: { tool_call_completed: { call_id } } })
// Cursor's copy of an image, and a generated image's write, both name no call.
const imageWrite = (id: number, data: Uint8Array, file = path.join(currentAssets(), "cvs.png")) => frame({
  exec_server_message: { id, write_args: { path: file, file_bytes: data } },
})
const generateImageStarted = (call_id: string) => frame({ interaction_update: { tool_call_started: {
  call_id, tool_call: { generate_image_tool_call: { args: { description: "a red fox in the snow" } } },
} } })

/**
 * A Run whose conversation holds `inputImages`, with `cursor_image_save`
 * advertised. `closeCleanly` ends its stream the way Cursor ends a finished Run;
 * after `endWithoutNotice`, the next write fails as on a stream Cursor ended
 * before the provider noticed.
 */
function imageRun(
  frames: Frame[],
  inputImages: readonly Uint8Array[] = [],
  sessionId = "input-image-run",
  workspace?: string,
) {
  workspace ??= currentWorkspace
  const writes: Uint8Array[] = []
  let closed = false
  let endedUnnoticed = false
  let terminal: ((event: { kind: "remote-clean-close" }) => void) | undefined
  const iterator: AsyncIterator<Frame> = {
    next: async () => {
      const value = frames.shift()
      // The transport stamps each frame's arrival; a test that sets its own keeps it.
      if (value && frameArrival(value) === undefined) recordFrameArrivalForTests(value)
      return value ? { done: false, value } : { done: true, value: undefined }
    },
  }
  const tools = [{ name: CURSOR_IMAGE_SAVE_TOOL, description: cursorImageSaveTool.description }]
  const historyImages = runHistoryImages()
  noteHistoryImagesSent(historyImages, inputImages.map(imageContentHash), 0, "user-turn")
  const session = sessionFixture({
    sessionId, conversationId: "input-image-conversation", openCodeSessionId: HOST_SESSION,
    // Exercise the full permission, collision and recovery path when copying is opted in.
    copyInputImages: true,
    stream: {
      write(data) {
        if (endedUnnoticed) {
          closed = true
          throw new CursorRunInterruptedError("Cursor Run stream is no longer writable")
        }
        writes.push(data)
      },
      end() {}, destroy() {}, isClosed: () => closed,
      onTerminal: (listener) => {
        terminal = listener as typeof terminal
        return () => { terminal = undefined }
      },
      frames: () => ({ [Symbol.asyncIterator]: () => iterator }),
    },
    frames: iterator, pending: new Map(), displayToolCalls: new Map(),
    nextBridgedExecId: 900_000, blobs: new Map(), toolCatalog: tools,
    toolDescriptors: toolsToDescriptors(tools, "opencode"),
    requestContext: { env: { workspace_paths: [workspace] } },
    allowTools: true, pumpActive: false, heartbeat: null, historyImages,
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
  })
  const closeCleanly = () => {
    closed = true
    terminal?.({ kind: "remote-clean-close" })
  }
  const endWithoutNotice = () => { endedUnnoticed = true }
  // Cursor's response has ended; the transport announces it a moment later.
  const endResponse = () => { closed = true }
  return {
    session, writes, frames, workspace, closeCleanly, endWithoutNotice, endResponse,
    assets: path.join(opencodeProjectDir(workspace), "assets"),
  }
}

const writeResults = (writes: readonly Uint8Array[]) => writes
  .map((bytes) => decodeMessage<any>("AgentClientMessage", bytes).exec_client_message?.write_result)
  .filter(Boolean)

const injectedNotes = (writes: readonly Uint8Array[]) => writes
  .map((bytes) => decodeMessage<any>("AgentClientMessage", bytes).conversation_action?.inject_context_action)
  .filter(Boolean)
  .map((action) => action.user_context.user_message.text as string)

const ids = { textId: "text", reasoningId: "reasoning" }

/** Pump to the save step, answer it with `outcome`, and return the save call. */
async function saveStep(run: ReturnType<typeof imageRun>, execId: number, outcome: "saved" | "denied" | "failed") {
  const first = collect()
  await pump(run.session, first.controller, ids)
  const save = first.parts.find((part) => part.type === "tool-call")
  expect(save).toMatchObject({ toolName: CURSOR_IMAGE_SAVE_TOOL })
  if (save?.type !== "tool-call") throw new Error("missing image save")
  const error = outcome === "denied" ? `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`
    : outcome === "failed" ? "Could not save the generated image: disk full" : undefined
  const metadata = run.session.pending.get(execId)?.resultMetadata
  // Only this provider's saver leaves the receipt a success needs.
  const output = error ?? (await executeCursorImageSave(JSON.parse(save.input), saverContext(run.workspace))).output
  expect(await deliverContinuationResults(run.session, [{
    sessionId: run.session.sessionId, execId, toolCallId: save.toolCallId,
    toolName: CURSOR_IMAGE_SAVE_TOOL, output, ...(error ? { error } : {}),
  }])).toBe(run.session)
  return metadata
}

describe("direct input images", () => {
  function directRun(frames: Frame[], images: readonly Uint8Array[]) {
    const run = imageRun(frames, images)
    delete run.session.copyInputImages
    run.session.hostAgent = "build"
    return run
  }

  it("answers a burst of echoed images without staging, writing or ending the host step", async () => {
    const images = Array.from({ length: 35 }, (_, n) => Uint8Array.of(...PNG_A, n))
    const resume = Uint8Array.of(10, 2, 9, 2)
    const run = directRun([], images)
    run.frames.push(...images.map((data, i) => imageWrite(i, data, path.join(run.assets, `shot-${i}.png`))),
      checkpoint(resume), frame({ interaction_update: { text_delta: { text: "Answer" } } }), ended())
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type.startsWith("tool-"))).toEqual([])
    expect(reply.parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["Answer"])
    expect(reply.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
    expect(writeResults(run.writes)).toHaveLength(images.length)
    // Refused without a path: no file exists for the model to use.
    expect(writeResults(run.writes).every(r => r.rejected && !r.rejected.path && !r.success)).toBe(true)
    expect(injectedNotes(run.writes)).toEqual([expect.stringContaining("available directly")])
    expect(historyCoverage(run.session.replaySafety, new Set())).toEqual({
      hostExecs: 0, answers: { "input-image-copy": images.length }, complete: true,
    })
    expect(run.session.pending.size).toBe(0)
    expect(pendingCursorImageCount()).toBe(0)
    expect(fs.existsSync(run.assets)).toBe(false)
    expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
      .toEqual(new Set(images.map(imageContentHash)))
  })

  it.each([true, false])("keeps the saver private and rechecks permission on continuation (allowed: %s)", async allowed => {
    const run = directRun([generateImageStarted("gen"), imageWrite(1, PNG_A), ended()], [PNG_A])
    const read = { type: "function", name: "read", inputSchema: { type: "object" } } as const
    const saver = { type: "function", name: CURSOR_IMAGE_SAVE_TOOL, description: cursorImageSaveTool.description,
      inputSchema: { type: "object", properties: cursorImageSaveTool.args } } as const
    await refreshHeldSessionToolCatalog(run.session, { prompt: [], tools: [read, saver] })
    if (!allowed) await refreshHeldSessionToolCatalog(run.session, { prompt: [], tools: [read] })
    expect(run.session.toolDescriptors.map(t => t.tool_name)).toEqual(["read"])
    expect(run.session.toolCatalog?.some(t => t.name === CURSOR_IMAGE_SAVE_TOOL)).toBe(true)
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    const calls = reply.parts.filter(part => part.type === "tool-call")
    if (allowed) {
      expect(calls).toMatchObject([{ toolName: CURSOR_IMAGE_SAVE_TOOL }])
      expect(writeResults(run.writes)).toEqual([])
    } else {
      expect(calls).toEqual([])
      expect(pendingCursorImageCount()).toBe(0)
      expect(writeResults(run.writes)).toMatchObject([{ rejected: { path: "", reason: expect.stringContaining("on this turn") } }])
    }
  })

  it("leaves a pre-existing file alone and continues with a real generated image of identical bytes", async () => {
    const run = directRun([], [PNG_A])
    fs.mkdirSync(run.assets, { recursive: true })
    const target = path.join(run.assets, "input.png")
    fs.writeFileSync(target, PNG_B)
    run.frames.push(imageWrite(1, PNG_A, target), generateImageStarted("real"), imageWrite(2, PNG_A), ended())
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    const calls = reply.parts.filter(part => part.type === "tool-call")
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ toolName: CURSOR_IMAGE_SAVE_TOOL })
    expect(run.session.pending.get(2)?.resultMetadata?.generateImageCallId).toBe("real")
    expect(run.session.pending.has(1)).toBe(false)
    expect(historyCoverage(run.session.replaySafety, new Set())).toEqual({
      hostExecs: 1, answers: { "input-image-copy": 1 }, complete: false,
    })
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_B))
    expect(fs.readdirSync(run.assets)).toEqual(["input.png"])
    expect(writeResults(run.writes)).toHaveLength(1)
  })

  it("waits for the actual permission result of an explicit workspace save of identical bytes", async () => {
    const run = directRun([], [PNG_A])
    const target = path.join(run.workspace, "requested.png")
    run.frames.push(imageWrite(1, PNG_A, target), ended())
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    const save = reply.parts.find(part => part.type === "tool-call")
    if (!save || save.toolName !== CURSOR_IMAGE_SAVE_TOOL) throw new Error("missing real save")
    expect(writeResults(run.writes)).toEqual([])
    const denial = `${IMAGE_PERMISSION_DENIED_PREFIX} declined`
    await expect(executeCursorImageSave(JSON.parse(save.input), saverContext(run.workspace, async () => {
      throw new Error("declined")
    }))).rejects.toThrow(denial)
    await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: save.toolCallId,
      toolName: save.toolName, output: denial, error: denial,
    }])
    // Cursor's own refusal variant, naming no path: nothing was written there.
    expect(writeResults(run.writes)).toMatchObject([{ permission_denied: { path: "", directory: "", error: "declined" } }])
    expect(injectedNotes(run.writes)).toEqual([])
    expect(fs.existsSync(target)).toBe(false)
  })

  it("never discards a possible output while two generations are open", async () => {
    const run = directRun([generateImageStarted("a"), generateImageStarted("b"), imageWrite(1, PNG_A), ended()], [PNG_A])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata?.inputImage).toBeUndefined()
    expect(metadata?.generateImageCallId).toBeUndefined()
    expect(run.session.unacknowledgedHostResults).toEqual([{ callId: undefined, afterFrame: expect.any(Number) }])
  })

  it("refuses unrecognized bytes in the managed assets folder explicitly, without a host step", async () => {
    const run = directRun([imageWrite(1, PNG_B), ended()], [PNG_A])
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toMatchObject([{ rejected: { path: "", reason: unverifiedWriteReason("uncorrelated-image") } }])
    expect(pendingCursorImageCount()).toBe(0)
    expect(fs.existsSync(run.assets)).toBe(false)
  })

  it("keeps the save tool for a correlated write of matching bytes", async () => {
    const run = directRun([frame({ exec_server_message: { id: 1, write_args: {
      path: "assets/explicit.png", file_bytes: PNG_A, tool_call_id: "model-request",
    } } }), ended()], [PNG_A])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata?.inputImage).toBeUndefined()
    expect(injectedNotes(run.writes)).toEqual([])
    expect(fs.readFileSync(path.join(run.assets, "explicit.png"))).toEqual(Buffer.from(PNG_A))
  })
})

describe("Cursor's input-image writes", () => {
  it.each(["saved", "denied", "failed"] as const)(
    "let later checkpoints resume the Run once %s, and the turn ends holding the image",
    async outcome => {
      const resume = Uint8Array.of(10, 2, 7, 7)
      const run = imageRun([imageWrite(1, PNG_A), checkpoint(resume), ended()], [PNG_A])
      const metadata = await saveStep(run, 1, outcome)
      expect(metadata).toMatchObject({ inputImage: true })
      expect(metadata?.generateImageCallId).toBeUndefined()
      expect(run.session.unacknowledgedHostResults ?? []).toEqual([])
      await pump(run.session, collect().controller, ids)

      expect(run.session.resumeCheckpoint).toEqual(resume)
      // So the next Run skips the image and Cursor does not write it again.
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
        .toEqual(new Set([imageContentHash(PNG_A)]))
    },
  )

  it.each(["saved", "skipped in plan mode"] as const)(
    "does not count a checkpoint from before the %s copy",
    async mode => {
      const early = Uint8Array.of(10, 2, 1, 1)
      const run = imageRun([checkpoint(early), imageWrite(1, PNG_A), ended()], [PNG_A])
      if (mode === "saved") await saveStep(run, 1, "saved")
      else run.session.hostAgent = "plan"
      await pump(run.session, collect().controller, ids)
      expect(run.session.resumeCheckpoint).toBeUndefined()
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, early)).toBeUndefined()
    },
  )

  it("refuses any other uncorrelated write, which no completion could acknowledge, and resumes past the refusal", async () => {
    const later = Uint8Array.of(10, 2, 3, 3)
    const run = imageRun([imageWrite(1, PNG_B), checkpoint(later), ended()], [PNG_A])
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toMatchObject([{ rejected: { reason: unverifiedWriteReason("uncorrelated-image") } }])
    // Nothing waits on the host, so the checkpoint Cursor sent after the refusal holds it.
    expect(run.session.unacknowledgedHostResults ?? []).toEqual([])
    expect(run.session.resumeCheckpoint).toEqual(later)
  })

  it("does not take a model's own write of matching bytes for Cursor's copy", async () => {
    const run = imageRun([frame({ exec_server_message: { id: 1, write_args: {
      path: "/elsewhere/assets/cvs.png", file_bytes: PNG_A, tool_call_id: "model-write",
    } } }), ended()], [PNG_A])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata?.inputImage).toBeUndefined()
    expect(metadata?.path).toEndWith(`${path.sep}cvs.png`)
  })

  it("saves a same-named different image beside the first and reports that path to Cursor", async () => {
    const run = imageRun([imageWrite(1, PNG_B), ended()], [PNG_B])
    fs.mkdirSync(run.assets, { recursive: true })
    fs.writeFileSync(path.join(run.assets, "cvs.png"), PNG_A)
    const hashed = path.join(run.assets, `cvs-${imageContentHash(PNG_B).slice(0, 12)}.png`)
    const metadata = await saveStep(run, 1, "saved")
    // The save asked for Cursor's path; the name it actually created is the receipt's.
    expect(metadata?.path).toBe(path.join(run.assets, "cvs.png"))
    const result = run.writes
      .map((bytes) => decodeMessage<any>("AgentClientMessage", bytes).exec_client_message?.write_result)
      .find(Boolean)
    expect(result.success).toMatchObject({ path: hashed, file_size: PNG_B.length })
    expect(fs.readFileSync(path.join(run.assets, "cvs.png"))).toEqual(Buffer.from(PNG_A))
    expect(fs.readFileSync(hashed)).toEqual(Buffer.from(PNG_B))
  })
})

describe("Cursor's input-image writes, which Cursor never waits for", () => {
  it("get no reply before the host saves, then exactly one receipt from the save's real result", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    const first = collect()
    await pump(run.session, first.controller, ids)
    expect(writeResults(run.writes)).toEqual([])
    expect(run.session.pending.get(1)).toMatchObject({ answered: true, toolName: CURSOR_IMAGE_SAVE_TOOL })
    expect(run.session.heartbeat).toBeNull()
    const call = first.parts.find(part => part.type === "tool-call")
    if (call?.type !== "tool-call") throw new Error("missing image save")
    const saved = await executeCursorImageSave(JSON.parse(call.input), saverContext(run.workspace))
    const save = run.session.pending.get(1)!
    expect(await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: call.toolCallId,
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: saved.output,
    }])).toBe(run.session)
    expect(save.state).toBe("delivered")
    expect(writeResults(run.writes)).toMatchObject([
      { success: { path: path.join(run.assets, "cvs.png"), lines_created: 0, file_size: PNG_A.length } },
    ])
    expect(run.session.unacknowledgedHostResults ?? []).toEqual([])
  })

  it("never take a host's word for a save: text claiming success without this provider's receipt is a failure", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    expect(await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: "Saved image to somewhere/cvs.png (9 bytes).",
    }])).toBe(run.session)
    const results = writeResults(run.writes)
    expect(results).toHaveLength(1)
    expect(results[0].success).toBeUndefined()
    expect(results[0].error).toMatchObject({ path: "", error: expect.stringContaining("The image was not saved") })
    expect(injectedNotes(run.writes)).toEqual([expect.stringContaining("was not saved")])
    expect(fs.existsSync(run.assets)).toBe(false)
  })

  it.each(["saved", "denied"] as const)(
    "keep a Run Cursor ended cleanly during the save, and play its reply once the save is %s",
    async outcome => {
      const resume = Uint8Array.of(10, 2, 4, 4)
      const run = imageRun([
        imageWrite(1, PNG_A), checkpoint(resume),
        frame({ interaction_update: { text_delta: { text: "Red" } } }), ended(),
      ], [PNG_A])
      await pump(run.session, collect().controller, ids)
      run.session.policy = { ...run.session.policy, heartbeatMs: 20 }
      attachSessionHeartbeat(run.session)
      const sent = run.writes.length
      run.closeCleanly()
      expect(run.session.closed).toBe(false)
      // Nothing more is written to the ended stream, not even a heartbeat.
      expect(run.session.heartbeat).toBeNull()
      await new Promise((resolve) => setTimeout(resolve, run.session.policy.heartbeatMs + 50))
      expect(run.session.closed).toBe(false)
      expect(run.writes).toHaveLength(sent)
      const error = outcome === "denied" ? `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user` : undefined
      expect(await deliverContinuationResults(run.session, [{
        sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
        toolName: CURSOR_IMAGE_SAVE_TOOL, output: error ?? "Saved the generated image", ...(error ? { error } : {}),
      }])).toBe(run.session)
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(reply.parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Red"])
      expect(reply.parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
      expect(run.session.closed).toBe(true)
      // The turn ended on its own checkpoint, so the next Run skips the image.
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
        .toEqual(new Set([imageContentHash(PNG_A)]))
    },
  )

  it.each(["ended", "ending unnoticed"] as const)(
    "answer a later image's copy queued in a Run Cursor %s, without writing to it",
    async (state) => {
      const run = imageRun([
        imageWrite(1, PNG_A), imageWrite(2, PNG_B, path.join(currentAssets(), "other.png")),
        frame({ interaction_update: { text_delta: { text: "Two" } } }), ended(),
      ], [PNG_A, PNG_B])
      await pump(run.session, collect().controller, ids)
      if (state === "ended") run.closeCleanly()
      else run.endWithoutNotice()
      expect(await deliverContinuationResults(run.session, [{
        sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
        toolName: CURSOR_IMAGE_SAVE_TOOL, output: "Saved the generated image",
      }])).toBe(run.session)
      const second = collect()
      await pump(run.session, second.controller, ids)
      expect(second.parts.find((part) => part.type === "tool-call")).toMatchObject({ toolName: CURSOR_IMAGE_SAVE_TOOL })
      expect(run.session.pending.get(2)).toMatchObject({ answered: true })
      // The Run Cursor ended takes no receipt at all.
      expect(writeResults(run.writes)).toEqual([])
      if (state === "ending unnoticed") return
      expect(await deliverContinuationResults(run.session, [{
        sessionId: run.session.sessionId, execId: 2, toolCallId: "cursor_input-image-run_2",
        toolName: CURSOR_IMAGE_SAVE_TOOL, output: "Saved the generated image",
      }])).toBe(run.session)
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(reply.parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Two"])
      expect(reply.parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    },
  )

  it("are all saved when 35 are staged before the host saves the first", async () => {
    const images = Array.from({ length: 35 }, (_, i) => Uint8Array.of(...PNG_A.subarray(0, 8), i))
    const run = imageRun([
      ...images.map((data, i) => imageWrite(i + 1, data, path.join(currentAssets(), `shot-${i}.png`))),
      ended(),
    ], images)
    const saves: LanguageModelV3StreamPart[] = []
    for (let pass = 0; pass < 35 && saves.length < 35; pass++) {
      const step = collect()
      await pump(run.session, step.controller, ids)
      saves.push(...step.parts.filter((part) => part.type === "tool-call"))
    }
    expect(saves).toHaveLength(35)
    const ctx = saverContext(run.workspace)
    for (const save of saves) {
      if (save.type === "tool-call") await executeCursorImageSave(JSON.parse(save.input), ctx)
    }
    expect(fs.readdirSync(run.assets).sort()).toEqual(images.map((_, i) => `shot-${i}.png`).sort())
    expect(images.map((image, i) => Buffer.compare(
      fs.readFileSync(path.join(run.assets, `shot-${i}.png`)),
      Buffer.from(image),
    ))).toEqual(images.map(() => 0))
  })

  it("refuse only the new write at capacity and save it after an earlier image is discarded", async () => {
    const data = new Uint8Array(MAX_STAGED_IMAGE_BYTES)
    const held = Array.from({ length: MAX_RETAINED_IMAGE_BYTES / data.length }, (_, i) => stageCursorImage({
      path: `held-${i}.png`, mime: "image/png", data, sessionId: "ses_held",
    }))
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    const refused = collect()
    await pump(run.session, refused.controller, ids)
    expect(refused.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toMatchObject([{ rejected: { path: "", reason: expect.stringContaining("byte budget") } }])
    expect(injectedNotes(run.writes)).toEqual([
      expect.stringContaining(`The copy of an attached image meant for ${path.join(run.assets, "cvs.png")} was not saved`),
    ])
    expect(injectedNotes(run.writes)[0]).toContain("byte budget")
    expect(fs.existsSync(run.assets)).toBe(false)

    discardPendingCursorImage(held.pop()!)
    const retry = imageRun([imageWrite(2, PNG_A), ended()], [PNG_A], "image-capacity-retry", run.workspace)
    const accepted = collect()
    await pump(retry.session, accepted.controller, ids)
    const save = accepted.parts.find(part => part.type === "tool-call")
    expect(save).toMatchObject({ toolName: CURSOR_IMAGE_SAVE_TOOL })
    if (save?.type !== "tool-call") throw new Error("missing image save")
    const permissions: string[] = []
    await executeCursorImageSave(JSON.parse(save.input), saverContext(retry.workspace, async request => {
      permissions.push(request.permission)
    }))
    expect(permissions).toEqual(["external_directory", "edit"])
    expect(fs.readFileSync(path.join(retry.assets, "cvs.png"))).toEqual(Buffer.from(PNG_A))
    expect(held.map((id) => takePendingCursorImage(id)?.data)).toEqual(held.map(() => data))
  })

  const fillImageBudget = () => {
    const data = new Uint8Array(MAX_STAGED_IMAGE_BYTES)
    for (let i = 0; i < MAX_RETAINED_IMAGE_BYTES / data.length; i++) {
      stageCursorImage({ path: `held-${i}.png`, mime: "image/png", data })
    }
  }

  const unstagedTriggers = [
    ["staging refusal", () => { fillImageBudget() }],
    ["plan-mode skip", (run: ReturnType<typeof imageRun>) => { run.session.hostAgent = "plan" }],
  ] as const

  it.each(
    unstagedTriggers.flatMap(([trigger, setup]) =>
      (["ended", "ending unnoticed"] as const).map(state => [trigger, setup, state] as const),
    ),
  )("keep a %s note for the next turn (%p, %s)", async (_trigger, setup, state) => {
    const resume = Uint8Array.of(10, 2, 12, 1)
    const run = imageRun([imageWrite(1, PNG_A), checkpoint(resume), ended()], [PNG_A])
    setup(run)
    if (state === "ended") run.closeCleanly()
    else run.endWithoutNotice()
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.find(part => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
      .toEqual(new Set([imageContentHash(PNG_A)]))
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toEqual([])
    expect(injectedNotes(run.writes)).toEqual([])
    expect(releaseHostNoteInjectionsForTests(HOST_SESSION).undelivered).toEqual([
      expect.stringContaining(`The copy of an attached image meant for ${path.join(run.assets, "cvs.png")} was not saved`),
    ])
  })

  it("retain a staging-refusal note when its later write-result reply fails", async () => {
    fillImageBudget()
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    const write = run.session.stream.write.bind(run.session.stream)
    run.session.stream.write = data => {
      const message = decodeMessage<{ exec_client_message?: { write_result?: unknown } }>("AgentClientMessage", data)
      if (message.exec_client_message?.write_result) {
        throw new CursorRunInterruptedError("copy refusal reply failed")
      }
      return write(data)
    }
    await expect(pump(run.session, collect().controller, ids)).rejects.toThrow("copy refusal reply failed")
    expect(injectedNotes(run.writes)).toHaveLength(1)
    expect(releaseHostNoteInjectionsForTests(HOST_SESSION).inFlight).toEqual([injectedNotes(run.writes)])
    // The pumping owner closes or replaces the failed attempt.
    sessionManager.close(run.session, "remote-error")
    expect(releaseHostNoteInjectionsForTests(HOST_SESSION).undelivered).toEqual(injectedNotes(run.writes))
  })

  it.each(["notice drain", "refusal reply"] as const)(
    "plays the queued finish when Cursor ends during the skipped copy's %s",
    async phase => {
      const resume = Uint8Array.of(10, 2, 12, 2)
      const resumeFrame = checkpoint(resume)
      const run = imageRun([imageWrite(1, PNG_A), resumeFrame, ended()], [PNG_A])
      run.session.hostAgent = "plan"
      const write = run.session.stream.write.bind(run.session.stream)
      run.session.stream.write = data => {
        if (injectedNotes([data]).length) {
          const accepted = write(data)
          if (phase === "notice drain") return false
          recordFrameArrivalForTests(resumeFrame)
          run.endWithoutNotice()
          return accepted
        }
        return write(data)
      }
      run.session.stream.waitForDrain = async () => {
        recordFrameArrivalForTests(resumeFrame)
        run.endResponse()
        throw new CursorRunInterruptedError("Cursor Run stream ended before drain")
      }

      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(reply.parts.find(part => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
      expect(run.session.resumeCheckpoint).toEqual(resume)
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
        .toEqual(new Set([imageContentHash(PNG_A)]))
      expect(releaseHostNoteInjectionsForTests(HOST_SESSION).undelivered).toEqual(injectedNotes(run.writes))
    },
  )

  it.each(["unadvertised", "excluded from this turn"] as const)(
    "reports a passive copy refusal when the save tool is %s",
    async availability => {
      const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
      if (availability === "unadvertised") {
        run.session.toolCatalog = []
        run.session.toolDescriptors = toolsToDescriptors([], "opencode")
      } else {
        run.session.permittedToolNames = new Set(["read"])
      }
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
      expect(injectedNotes(run.writes)).toEqual([
        expect.stringContaining("The image itself is still in this conversation."),
      ])
      expect(writeResults(run.writes)).toMatchObject([{ rejected: { path: "", reason: expect.stringContaining("cannot save binary") } }])
      expect(pendingCursorImageCount()).toBe(0)
    },
  )

  describe("on a text-only Run", () => {
    const text = (value: string) => frame({ interaction_update: { text_delta: { text: value } } })
    const textOnlyRun = (frames: Frame[]) => {
      const run = imageRun(frames, [PNG_A])
      run.session.allowTools = false
      return run
    }
    const answer = (parts: readonly LanguageModelV3StreamPart[]) =>
      parts.map(part => part.type === "text-delta" ? part.delta : "").join("")

    it("are refused without dropping the answer around them", async () => {
      const run = textOnlyRun([
        text("I can't run "), imageWrite(1, PNG_A), text("the tests in this text-only request."), ended(),
      ])
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      // Shaped like a refusal, but no tool of the model's was refused.
      expect(answer(reply.parts)).toBe("I can't run the tests in this text-only request.")
      expect(writeResults(run.writes)).toMatchObject([{ error: {} }])
      expect(pendingCursorImageCount()).toBe(0)
    })

    it("do not fail the finish Cursor queued before the refusal could be written", async () => {
      const run = textOnlyRun([text("Two stripes."), imageWrite(1, PNG_A), ended()])
      run.endWithoutNotice()
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(answer(reply.parts)).toBe("Two stripes.")
      expect(reply.parts.find(part => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    })

    it("still report a refusal that fails on an open Run", async () => {
      const run = textOnlyRun([text("Two stripes."), imageWrite(1, PNG_A), ended()])
      run.session.stream.write = () => { throw new CursorRunInterruptedError("refusal reply failed") }
      await expect(pump(run.session, collect().controller, ids)).rejects.toThrow("refusal reply failed")
    })

    it("differ from a generated image's write, which is the model's refused tool", async () => {
      const frames = () => [
        text("Drawing it."), generateImageStarted("gen-1"), imageWrite(1, PNG_B), text("Fox in snow"), ended(),
      ]
      const run = textOnlyRun(frames())
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(answer(reply.parts).trim()).toBe("Fox in snow")

      const cut = textOnlyRun(frames())
      cut.endWithoutNotice()
      await expect(pump(cut.session, collect().controller, ids)).rejects.toThrow("no longer writable")
    })
  })

  it("reports interruption when the optional notice races EOF without a queued finish", async () => {
    const run = imageRun([imageWrite(1, PNG_A)], [PNG_A])
    run.session.hostAgent = "plan"
    run.endWithoutNotice()
    const reply = collect()
    await expect(pump(run.session, reply.controller, ids)).rejects.toThrow("ended before turn_ended")
    expect(reply.parts.find(part => part.type === "finish")).toBeUndefined()
  })

  it.each([
    { hostAgent: "plan" },
    { hostAgent: "build", sessionEditsDenied: true },
    { hostAgent: "build", copyInputImages: false },
  ])("lets the host authorize identical image bytes for an explicit workspace path under %j", async mode => {
    const run = imageRun([], [PNG_A])
    const target = path.join(run.workspace, "explicit.png")
    run.frames.push(imageWrite(1, PNG_A, target), ended())
    Object.assign(run.session, mode)
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    const call = reply.parts.find(part => part.type === "tool-call")
    expect(call?.toolName).toBe(CURSOR_IMAGE_SAVE_TOOL)
    expect(writeResults(run.writes)).toEqual([])
    const permissions: { permission: string; patterns: string[] }[] = []
    await executeCursorImageSave(JSON.parse(call!.input), saverContext(run.workspace, async ({ permission, patterns }) => {
      permissions.push({ permission, patterns })
    }))
    expect(permissions).toEqual([{ permission: "edit", patterns: ["explicit.png"] }])
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
  })

  it.each(
    unstagedTriggers.flatMap(([trigger, setup]) =>
      ([PNG_A, PNG_B] as const).map(existing => [trigger, setup, existing] as const),
    ),
  )("do not claim an existing target is absent after a %s", async (_trigger, setup, existing) => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    setup(run)
    fs.mkdirSync(run.assets, { recursive: true })
    const target = path.join(run.assets, "cvs.png")
    fs.writeFileSync(target, existing)
    await pump(run.session, collect().controller, ids)
    expect(injectedNotes(run.writes)).toEqual([
      expect.stringContaining(`The copy of an attached image meant for ${target} was not saved`),
    ])
    expect(injectedNotes(run.writes)[0]).not.toContain("file does not exist")
    expect(fs.readFileSync(target)).toEqual(Buffer.from(existing))
    expect(fs.readdirSync(run.assets)).toEqual(["cvs.png"])
  })

  it("report an oversized input copy's staging failure to the model too", async () => {
    const oversized = new Uint8Array(MAX_STAGED_IMAGE_BYTES + 1)
    oversized.set(PNG_A)
    const run = imageRun([imageWrite(1, oversized), ended()], [oversized])
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(injectedNotes(run.writes)).toEqual([expect.stringContaining("above the")])
    expect(pendingCursorImageCount()).toBe(0)
  })

  it("leave a generated image's capacity refusal on its correlated write result", async () => {
    fillImageBudget()
    const run = imageRun([generateImageStarted("gen-full"), imageWrite(1, PNG_A), ended()])
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toMatchObject([{ rejected: { path: "", reason: expect.stringContaining("byte budget") } }])
    expect(injectedNotes(run.writes)).toEqual([])
  })

  it("tell the model a declined copy is not on disk, in the running turn", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    const denial = `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`
    expect(await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: denial, error: denial,
    }])).toBe(run.session)
    expect(injectedNotes(run.writes)).toEqual([
      `The copy of an attached image meant for ${path.join(run.assets, "cvs.png")} was not saved (rejected by the user), `
        + "so no file was written for it. The image itself is still in this conversation.",
    ])
  })

  it("tell the model a declined copy is not on disk on the next turn, once Cursor ended the Run", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    run.closeCleanly()
    const denial = `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`
    expect(await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: denial, error: denial,
    }])).toBe(run.session)
    expect(injectedNotes(run.writes)).toEqual([])
    expect(releaseHostNoteInjectionsForTests(HOST_SESSION).undelivered).toEqual([
      expect.stringContaining(`${path.join(run.assets, "cvs.png")} was not saved (rejected by the user)`),
    ])
  })

  const playsReply = async (run: ReturnType<typeof imageRun>) => {
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Red"])
    expect(reply.parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
  }
  const saved = (run: ReturnType<typeof imageRun>) => deliverContinuationResults(run.session, [{
    sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
    toolName: CURSOR_IMAGE_SAVE_TOOL, output: "Saved the generated image",
  }])

  it("deliver a save's result after Cursor ended the Run but before the end is announced", async () => {
    const run = imageRun([imageWrite(1, PNG_A), frame({ interaction_update: { text_delta: { text: "Red" } } }), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    run.endResponse()
    expect(sessionManager.classify(run.session.sessionId, 1)).toMatchObject({ kind: "deliverable" })
    expect(await saved(run)).toBe(run.session)
    run.closeCleanly()
    expect(run.session.closed).toBe(false)
    await playsReply(run)
  })

  it("keep a Run Cursor ends after the save's result was delivered and before its reply is played", async () => {
    const run = imageRun([imageWrite(1, PNG_A), frame({ interaction_update: { text_delta: { text: "Red" } } }), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    expect(await saved(run)).toBe(run.session)
    run.closeCleanly()
    expect(run.session.closed).toBe(false)
    await playsReply(run)
  })

  it("send no heartbeat to a Run whose end is not announced yet", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    run.session.policy = { ...run.session.policy, heartbeatMs: 20 }
    attachSessionHeartbeat(run.session)
    const sent = run.writes.length
    run.endResponse()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(run.writes).toHaveLength(sent)
    expect(run.session.closed).toBe(false)
    run.session.heartbeatCancel?.()
  })

  it.each(["saved", "declined"] as const)(
    "tell the model where a same-named copy went when it is %s beside Cursor's path",
    async (outcome) => {
      const run = imageRun([imageWrite(1, PNG_B), ended()], [PNG_B])
      const requested = path.join(run.assets, "cvs.png")
      const besides = path.join(run.assets, `cvs-${imageContentHash(PNG_B).slice(0, 12)}.png`)
      fs.mkdirSync(run.assets, { recursive: true })
      fs.writeFileSync(requested, PNG_A)
      await saveStep(run, 1, outcome === "saved" ? "saved" : "denied")
      expect(injectedNotes(run.writes)).toEqual([outcome === "saved"
        ? `The copy of an attached image meant for ${requested} was saved as ${besides}, because ${requested} holds a different file.`
        : `The copy of an attached image meant for ${requested} was not saved (rejected by the user), `
          + "so no file was written for it. The image itself is still in this conversation."])
      expect(writeResults(run.writes)).toMatchObject([outcome === "saved"
        ? { success: { path: besides, file_size: PNG_B.length } }
        : { permission_denied: { path: "", error: "rejected by the user" } }])
      expect(fs.readFileSync(requested)).toEqual(Buffer.from(PNG_A))
      expect(fs.existsSync(besides)).toBe(outcome === "saved")
    },
  )

  it("keep the Run when Cursor ends it while the step that answered is still ending", () => {
    const run = imageRun([], [PNG_A])
    sessionManager.registerPending(1, run.session, "write_result", CURSOR_IMAGE_SAVE_TOOL, false, { inputImage: true }, true)
    const owner = Symbol("pump")
    sessionManager.beginPump(run.session, owner)
    run.closeCleanly()
    sessionManager.endPump(run.session, owner)
    expect(run.session.closed).toBe(false)
    expect(sessionManager.classify(run.session.sessionId, 1)).toMatchObject({ kind: "deliverable" })
  })

  it("still close a Run Cursor ended while the host owes it a result", () => {
    const run = imageRun([], [PNG_A])
    sessionManager.registerPending(1, run.session, "write_result", CURSOR_IMAGE_SAVE_TOOL, false, { inputImage: true }, true)
    sessionManager.registerPending(2, run.session, "shell_stream", "bash")
    run.closeCleanly()
    expect(run.session.closed).toBe(true)
    expect(sessionManager.classify(run.session.sessionId, 1)).toMatchObject({ kind: "terminal", reason: "remote-clean-close" })
  })

  it.each([
    ["plan host agent", { hostAgent: "plan" }, "edits outside the plan file are disabled in plan mode"],
    ["session edits denied", { hostAgent: "build", sessionEditsDenied: true }, "session permissions deny edits"],
  ] as const)(
    "skip cursor_image_save under %s, keep a checkpoint arriving while the skip note drains, and confirm the image",
    async (_label, mode, expectedReason) => {
      const early = Uint8Array.of(10, 2, 11, 1)
      const resume = Uint8Array.of(10, 2, 11, 2)
      const earlyFrame = checkpoint(early)
      const writeFrame = imageWrite(1, PNG_A)
      const resumeFrame = checkpoint(resume)
      recordFrameArrivalForTests(earlyFrame)
      recordFrameArrivalForTests(writeFrame)
      const run = imageRun([
        earlyFrame,
        writeFrame,
        resumeFrame,
        frame({ interaction_update: { text_delta: { text: "Planned" } } }),
        ended(),
      ], [PNG_A])
      Object.assign(run.session, mode)
      const write = run.session.stream.write.bind(run.session.stream)
      run.session.stream.write = data => {
        const msg = decodeMessage<{ conversation_action?: { inject_context_action?: unknown } }>("AgentClientMessage", data)
        if (msg.conversation_action?.inject_context_action) {
          write(data)
          return false
        }
        return write(data)
      }
      run.session.stream.waitForDrain = async () => { recordFrameArrivalForTests(resumeFrame) }
      const reply = collect()
      await pump(run.session, reply.controller, ids)

      expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
      expect(reply.parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["Planned"])
      expect(reply.parts.find(part => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
      expect(pendingCursorImageCount()).toBe(0)
      expect(run.session.pending.size).toBe(0)
      expect(run.session.unacknowledgedHostResults ?? []).toEqual([])
      expect(fs.existsSync(run.assets)).toBe(false)
      expect(writeResults(run.writes)).toMatchObject([{ rejected: { path: "", reason: expectedReason } }])
      expect(injectedNotes(run.writes)).toEqual([
        `The copy of an attached image meant for ${path.join(run.assets, "cvs.png")} was not saved (${expectedReason}), `
          + "so no file was written for it. The image itself is still in this conversation.",
      ])
      expect(run.session.resumeCheckpoint).toEqual(resume)
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
        .toEqual(new Set([imageContentHash(PNG_A)]))
    },
  )

  it("refuse non-history bytes in plan mode as unverified, without an attachment-copy note", async () => {
    const run = imageRun([imageWrite(1, PNG_B), ended()], [PNG_A])
    run.session.hostAgent = "plan"
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toMatchObject([{ rejected: { path: "", reason: unverifiedWriteReason("uncorrelated-image") } }])
    expect(injectedNotes(run.writes)).toEqual([])
    expect(pendingCursorImageCount()).toBe(0)
  })

  // Frames are built inside the test: the managed assets folder belongs to the test's own workspace.
  it.each([
    ["a generated image in plan mode", "plan", () => [generateImageStarted("gen-plan"), imageWrite(1, PNG_A), ended()]],
    ["an opted-in input image in build mode", "build", () => [imageWrite(1, PNG_A), ended()]],
  ] as const)("still route %s through cursor_image_save", async (_label, hostAgent, frames) => {
    const run = imageRun(frames(), [PNG_A])
    run.session.hostAgent = hostAgent
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toMatchObject([
      { toolName: CURSOR_IMAGE_SAVE_TOOL },
    ])
    expect(injectedNotes(run.writes)).toEqual([])
  })
})

describe("a Run resumed after a cut", () => {
  const unavailable = (): Frame => ({ flags: 0x02, payload: new TextEncoder().encode(JSON.stringify({ error: { code: "unavailable" } })) })

  it("confirms the images the cut Run sent, which the resumed checkpoint holds", async () => {
    const cutAt = Uint8Array.of(10, 2, 5, 5)
    const resumedEnd = Uint8Array.of(10, 2, 6, 6)
    const cut = imageRun([checkpoint(cutAt), frame({ interaction_update: { text_delta: { text: "partial" } } }), unavailable()], [PNG_A])
    const resumed = imageRun([checkpoint(resumedEnd), ended()], [], "input-image-resumed", cut.workspace)
    const recoveries: unknown[] = []
    await pumpWithRecovery({
      initialSession: cut.session,
      controller: collect().controller,
      retryPolicy: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      recover: async (recovery) => {
        recoveries.push(recovery)
        return resumed.session
      },
    })
    expect(recoveries).toEqual([{ kind: "resume", conversationId: cut.session.conversationId, checkpoint: cutAt }])
    expect(heldHistoryImageHashes(HOST_SESSION, resumed.session.conversationId, resumedEnd))
      .toEqual(new Set([imageContentHash(PNG_A)]))
  })

  it("carries only the images sent before the checkpoint it resumes", async () => {
    const cutAt = Uint8Array.of(10, 2, 7, 7)
    const resumedEnd = Uint8Array.of(10, 2, 8, 8)
    const cut = imageRun([checkpoint(cutAt), unavailable()], [])
    const resumed = imageRun([checkpoint(resumedEnd), ended()], [], "input-image-resumed", cut.workspace)
    await pumpWithRecovery({
      initialSession: cut.session,
      controller: collect().controller,
      retryPolicy: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      recover: async () => resumed.session,
    })
    expect(heldHistoryImageHashes(HOST_SESSION, resumed.session.conversationId, resumedEnd)).toBeUndefined()
  })
})

describe("Grok Build artifact writes", () => {
  const pdf = Buffer.from("%PDF-1.7\n%%EOF\n")
  const mediaFixture = JSON.parse(fs.readFileSync(new URL("./fixtures/grok-build-media.vendor.json", import.meta.url), "utf8"))
  const mp4 = Buffer.from(mediaFixture.mp4Shape, "hex")
  function fixture(document: boolean) {
    const target = path.join(opencodeProjectDir(currentWorkspace), document ? "uploads/a_1234.pdf" : "assets/a.mp4")
    const bytes = document ? pdf : mp4
    const start = frame({ interaction_update: { tool_call_started: {
      call_id: "gen", tool_call: { generate_video_tool_call: { args: { prompt: "lake", file_path: "a.mp4" } } },
    } } })
    const run = imageRun([...(document ? [] : [start]), imageWrite(1, bytes, target),
      ...(document ? [] : [completed("gen")]), ended()])
    const state = run.session.nativeMedia = nativeRunMedia({ pdf: true, video: false, generatedVideo: true },
      { bytes: pdf.length, documents: document ? [{ filename: "a.pdf", data: pdf, mimeType: "application/pdf" }] : [], videos: [] },
      document ? undefined : "video")
    run.session.currentTools = [{ name: CURSOR_ARTIFACT_SAVE_TOOL, description: ARTIFACT_DESCRIPTION }]
    return { run, state, target, bytes }
  }
  it.each([true, false])("waits for a single permitted save and returns the actual file (PDF: %s)", async document => {
    const { run, state, target, bytes } = fixture(document)
    const step = collect()
    await pump(run.session, step.controller, ids)
    const tool = step.parts.find(part => part.type === "tool-call")
    if (tool?.type !== "tool-call") throw new Error("Missing artifact save")
    expect(tool.toolName).toBe(CURSOR_ARTIFACT_SAVE_TOOL)
    const args = JSON.parse(tool.input)
    expect(Object.keys(args)).toEqual(["artifact_id"])
    expect(writeResults(run.writes)).toHaveLength(0)
    expect(fs.existsSync(target)).toBe(false)
    const requested: string[] = []
    const context = saverContext(run.workspace, async request => { requested.push(request.permission) })
    await expect(executeCursorImageSave({ image_id: args.artifact_id }, context)).rejects.toThrow()
    await expect(executeCursorArtifactSave(args, { ...context, sessionID: "different" })).rejects.toThrow()
    const saved = await executeCursorArtifactSave(args, context)
    expect(requested).toEqual(["external_directory", "edit"])
    expect(fs.readFileSync(target)).toEqual(bytes)
    await expect(executeCursorArtifactSave(args, context)).rejects.toThrow()
    await deliverContinuationResults(run.session, [{ sessionId: run.session.sessionId, execId: 1,
      toolCallId: tool.toolCallId, toolName: tool.toolName, output: saved.output }])
    expect(writeResults(run.writes)).toHaveLength(1)
    expect(writeResults(run.writes)[0].success).toMatchObject({ path: fs.realpathSync(target), file_size: bytes.length })
    if (document) expect(state.uploads.get(uploadKey(target))?.saved).toBe(true)
    else {
      expect(state.command?.confirmed).toBe(true)
      expect(run.session.unacknowledgedHostResults?.[0]?.callId).toBe("gen")
      await pump(run.session, collect().controller, ids)
      expect(run.session.unacknowledgedHostResults).toEqual([])
    }
  })

  it("never reports an unreceipted host response as a local video", async () => {
    const { run, target, state } = fixture(false)
    const step = collect()
    await pump(run.session, step.controller, ids)
    const tool = step.parts.find(p => p.type === "tool-call")
    if (tool?.type !== "tool-call") throw new Error("Missing artifact save")
    await deliverContinuationResults(run.session, [{ sessionId: run.session.sessionId, execId: 1,
      toolCallId: tool.toolCallId, toolName: tool.toolName, output: "success" }])
    expect(state.command?.confirmed).toBe(false)
    expect(writeResults(run.writes)[0].error.error).toContain("not saved")
    expect(fs.existsSync(target)).toBe(false)
  })

  it("refuses collisions for fixed PDF names and stops if authorization is cancelled", async () => {
    const projectDir = tempDir()
    const target = path.join(projectDir, "uploads", "a.pdf")
    const stage = () => ({ artifact_id: stageCursorArtifact({ path: target, data: pdf, sessionId: HOST_SESSION,
      projectDir, mime: "application/pdf" }) })
    const controller = new AbortController()
    const context = saverContext(currentWorkspace, async ({ permission }) => {
      if (permission === "edit") controller.abort()
    })
    await expect(executeCursorArtifactSave(stage(), { ...context, signal: controller.signal })).rejects.toThrow()
    expect(fs.existsSync(path.dirname(target))).toBe(false)
    fs.mkdirSync(path.dirname(target))
    fs.writeFileSync(target, "another file")
    await expect(executeCursorArtifactSave(stage(), saverContext(currentWorkspace))).rejects.toThrow("No free name")
    expect(fs.readFileSync(target, "utf8")).toBe("another file")
    expect(fs.readdirSync(path.dirname(target))).toEqual(["a.pdf"])
  })
})

describe("a generated image's write", () => {
  it.each([
    ["is acknowledged by its GenerateImage completion", true],
    ["refuses a checkpoint until its GenerateImage completes", false],
  ] as const)("%s", async (_name, completesFirst) => {
    const resume = Uint8Array.of(10, 2, 9, 9)
    const after = completesFirst ? [completed("gen-1"), checkpoint(resume)] : [checkpoint(resume), completed("gen-1")]
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_B), ...after, ended()])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata).toMatchObject({ generateImageCallId: "gen-1" })
    expect(metadata?.inputImage).toBeUndefined()
    expect(run.session.unacknowledgedHostResults).toEqual([{ callId: "gen-1", afterFrame: expect.any(Number) }])
    await pump(run.session, collect().controller, ids)
    expect(run.session.unacknowledgedHostResults).toEqual([])
    expect(run.session.resumeCheckpoint).toEqual(completesFirst ? resume : undefined)
  })

  it("stays uncorrelated while two GenerateImage calls are open", async () => {
    const run = imageRun([generateImageStarted("gen-1"), generateImageStarted("gen-2"), imageWrite(1, PNG_B), ended()])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata?.generateImageCallId).toBeUndefined()
    expect(run.session.unacknowledgedHostResults).toEqual([{ callId: undefined, afterFrame: expect.any(Number) }])
  })

  it("is not taken for an input image that happens to match", async () => {
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_A), ended()], [PNG_A])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata).toMatchObject({ generateImageCallId: "gen-1" })
    expect(metadata?.inputImage).toBeUndefined()
  })

  const generatedWrite = (id: number, data: Uint8Array, file: string) => frame({
    exec_server_message: { id, write_args: { path: file, file_bytes: data, part_of_another_tool_call: 1 } },
  })

  it("with 1001 = 1 ahead of its events is saved by this provider's saver, byte for byte, while two generations run", async () => {
    const target = path.join(currentAssets(), "fox.png")
    // The first image is byte-identical to this turn's attachment; both writes precede any GenerateImage event.
    const run = imageRun([
      generatedWrite(1, PNG_A, target), generatedWrite(2, PNG_B, target),
      generateImageStarted("gen-1"), generateImageStarted("gen-2"), ended(),
    ], [PNG_A])
    const saves: Array<Extract<LanguageModelV3StreamPart, { type: "tool-call" }>> = []
    for (let pass = 0; pass < 4 && saves.length < 2; pass++) {
      const step = collect()
      await pump(run.session, step.controller, ids)
      for (const part of step.parts) if (part.type === "tool-call") saves.push(part)
    }
    expect(saves.map((save) => save.toolName)).toEqual([CURSOR_IMAGE_SAVE_TOOL, CURSOR_IMAGE_SAVE_TOOL])
    expect(run.session.frameEvents?.decisions).toEqual([
      { execId: 1, kind: "generated-image", reason: "step-generate-image" },
      { execId: 2, kind: "generated-image", reason: "step-generate-image" },
    ])
    expect(writeResults(run.writes)).toEqual([])
    const outputs = await Promise.all(saves.map((save) =>
      executeCursorImageSave(JSON.parse(save.input), saverContext(run.workspace))))
    const beside = path.join(run.assets, `fox-${imageContentHash(PNG_B).slice(0, 12)}.png`)
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
    expect(fs.readFileSync(beside)).toEqual(Buffer.from(PNG_B))
    expect(await deliverContinuationResults(run.session, saves.map((save, index) => ({
      sessionId: run.session.sessionId, execId: index + 1, toolCallId: save.toolCallId,
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: outputs[index]!.output,
    })))).toBe(run.session)
    expect(writeResults(run.writes)).toMatchObject([
      { success: { path: target, lines_created: 0, file_size: PNG_A.length } },
      { success: { path: beside, lines_created: 0, file_size: PNG_B.length } },
    ])
    expect(imageSaveReceiptCount()).toBe(0)
  })

  it.each(["before", "after"] as const)(
    "releases the receipt of a save that finished %s its Run closed",
    async (finished) => {
      const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_B), ended()])
      const step = collect()
      await pump(run.session, step.controller, ids)
      const save = step.parts.find((part) => part.type === "tool-call")
      if (save?.type !== "tool-call") throw new Error("missing image save")
      let approve: () => void = () => {}
      const approval = new Promise<void>((resolve) => { approve = resolve })
      const saving = executeCursorImageSave(JSON.parse(save.input), saverContext(run.workspace, () => approval))
      if (finished === "before") {
        approve()
        await saving
        expect(imageSaveReceiptCount()).toBe(1)
      }
      sessionManager.close(run.session)
      approve()
      await saving
      expect(imageSaveReceiptCount()).toBe(0)
      // The approved save itself still landed.
      expect(fs.readFileSync(path.join(run.assets, "cvs.png"))).toEqual(Buffer.from(PNG_B))
    },
  )

  it("releases the receipt of a save Cursor withdrew, and answers nothing for it", async () => {
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_B), ended()])
    const step = collect()
    await pump(run.session, step.controller, ids)
    const save = step.parts.find((part) => part.type === "tool-call")
    if (save?.type !== "tool-call") throw new Error("missing image save")
    const saved = await executeCursorImageSave(JSON.parse(save.input), saverContext(run.workspace))
    expect(sessionManager.markExecAborted(run.session, 1)).toBe(true)
    expect(imageSaveReceiptCount()).toBe(0)
    await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: save.toolCallId,
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: saved.output,
    }])
    expect(writeResults(run.writes)).toEqual([])
  })
})

describe("the name a save actually creates", () => {
  const hash = imageContentHash(PNG_B)
  const hashedName = `cvs-${hash.slice(0, 12)}.png`

  /** Stage `data` for `target` and save it with this provider's saver; the receipt-backed output names the file. */
  async function save(dir: string, target: string, data: Uint8Array, ask: (request: { permission: string; patterns: string[] }) => Promise<void> = async () => {}) {
    const id = stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data, sessionId: HOST_SESSION })
    const result = await executeCursorImageSave({ image_id: id }, saverContext(dir, ask))
    return /^Saved image to (.*) \(\d+ bytes\)\.$/.exec(result.output)![1]!
  }

  it("moves aside from a different image whose save is waiting for permission", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    const first = stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data: PNG_A, sessionId: HOST_SESSION })
    expect(takePendingCursorImage(first)).toBeDefined()
    expect(await save(dir, target, PNG_B)).toBe(path.join(dir, hashedName))
    expect(fs.existsSync(target)).toBe(false)
  })

  it.each(["declined", "approved"] as const)("keeps the name reserved until a save is %s", async (outcome) => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    const first = stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data: PNG_A, sessionId: HOST_SESSION })
    let answer: (approved: boolean) => void = () => {}
    const asked = new Promise<boolean>((resolve) => { answer = resolve })
    const firstSave = executeCursorImageSave({ image_id: first }, saverContext(dir, async () => {
      if (!await asked) throw new Error("rejected")
    })).catch((error: unknown) => error)
    await Promise.resolve()
    expect(await save(dir, target, PNG_B)).toBe(path.join(dir, hashedName))
    answer(outcome === "approved")
    await firstSave
    // The first image keeps its name; the second never took it.
    expect(fs.existsSync(target)).toBe(outcome === "approved")
    if (outcome === "approved") expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
  })

  it("refuses rather than overwrite when every name beside a taken one is taken", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    fs.writeFileSync(target, PNG_A)
    for (let n = 1; n <= 100; n++) {
      fs.writeFileSync(path.join(dir, `cvs-${hash.slice(0, 12)}${n === 1 ? "" : `-${n}`}.png`), `unrelated ${n}`)
    }
    await expect(save(dir, target, PNG_B)).rejects.toThrow("nothing was overwritten")
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
  })

  it("checks the name beside a taken one too, and never overwrites another file there", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    fs.writeFileSync(target, PNG_A)
    fs.writeFileSync(path.join(dir, hashedName), "an unrelated file")
    const next = path.join(dir, `cvs-${hash.slice(0, 12)}-2.png`)
    expect(await save(dir, target, PNG_B)).toBe(next)
    expect(fs.readFileSync(path.join(dir, hashedName), "utf8")).toBe("an unrelated file")
    // The same bytes sent again find their own file and write nothing.
    const before = fs.statSync(next).mtimeMs
    expect(await save(dir, target, PNG_B)).toBe(next)
    expect(fs.statSync(next).mtimeMs).toBe(before)
  })

  it("keeps a free target or one already holding the same bytes", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    expect(await save(dir, target, PNG_B)).toBe(target)
    expect(await save(dir, target, PNG_B)).toBe(target)
    expect(fs.readdirSync(dir)).toEqual(["cvs.png"])
  })

  it("moves aside from other bytes on disk, a link, or a directory", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    fs.writeFileSync(target, PNG_A)
    expect(await save(dir, target, PNG_B)).toBe(path.join(dir, hashedName))
    fs.rmSync(path.join(dir, hashedName))
    fs.rmSync(target)
    fs.writeFileSync(path.join(dir, "real.png"), PNG_B)
    fs.symlinkSync(path.join(dir, "real.png"), target)
    expect(await save(dir, target, PNG_B)).toBe(path.join(dir, hashedName))
    fs.rmSync(path.join(dir, hashedName))
    fs.rmSync(target)
    fs.symlinkSync(path.join(dir, "missing.png"), target)
    expect(await save(dir, target, PNG_B)).toBe(path.join(dir, hashedName))
    expect(fs.existsSync(path.join(dir, "missing.png"))).toBe(false)
    fs.rmSync(path.join(dir, hashedName))
    fs.rmSync(target)
    fs.mkdirSync(target)
    expect(await save(dir, target, PNG_B)).toBe(path.join(dir, hashedName))
  })

  it("asks permission again for the name it moves to", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    fs.writeFileSync(target, PNG_A)
    const asked: string[] = []
    await save(dir, target, PNG_B, async ({ permission, patterns }) => { asked.push(`${permission}:${patterns.join(",")}`) })
    expect(asked).toEqual([`edit:cvs.png`, `edit:${hashedName}`])
  })

  it("never overwrites a file another process creates during the permission wait", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    let first = true
    const saved = await save(dir, target, PNG_B, async () => {
      if (!first) return
      first = false
      fs.writeFileSync(target, PNG_A)
    })
    expect(saved).toBe(path.join(dir, hashedName))
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
    expect(fs.readFileSync(saved)).toEqual(Buffer.from(PNG_B))
  })

  it("leaves no partial file when the write fails after the name is taken", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    const huge = new Uint8Array(4)
    huge.set(PNG_B.subarray(0, 4))
    const id = stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data: huge, sessionId: HOST_SESSION })
    const writeFileSync = fs.writeFileSync
    const failing = (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === "number") throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" })
      return (writeFileSync as (...args: unknown[]) => void)(file, ...rest)
    }
    ;(fs as { writeFileSync: unknown }).writeFileSync = failing
    try {
      await expect(executeCursorImageSave({ image_id: id }, saverContext(dir))).rejects.toThrow("no space left on device")
    } finally {
      ;(fs as { writeFileSync: unknown }).writeFileSync = writeFileSync
    }
    expect(fs.existsSync(target)).toBe(false)
  })

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("moves aside from a same-size file it cannot read", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    fs.writeFileSync(target, PNG_A, { mode: 0o000 })
    expect(await save(dir, target, PNG_B)).toBe(path.join(dir, hashedName))
  })

  it("moves aside from a different image staged for the same name and not yet saved", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data: PNG_A, sessionId: HOST_SESSION })
    expect(await save(dir, target, PNG_B)).toBe(path.join(dir, hashedName))
  })

  it("keeps an extensionless name readable", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs")
    fs.writeFileSync(target, PNG_A)
    expect(await save(dir, target, PNG_B)).toBe(`${target}-${hash.slice(0, 12)}`)
  })

  it("does not let another session save, or burn, a handle", async () => {
    const dir = tempDir()
    const id = stageCursorImage({ path: path.join(dir, "cvs.png"), projectDir: dir, mime: "image/png", data: PNG_B, sessionId: HOST_SESSION })
    for (const sessionID of ["ses_other", undefined]) {
      await expect(executeCursorImageSave({ image_id: id }, { ...saverContext(dir), sessionID }))
        .rejects.toThrow("No pending Cursor image matches that id")
    }
    await executeCursorImageSave({ image_id: id }, saverContext(dir))
    expect(fs.readFileSync(path.join(dir, "cvs.png"))).toEqual(Buffer.from(PNG_B))
  })
})

describe("reads of an attachment copy this provider did not save", () => {
  const readCopy = (id: number, file: string) => frame({
    exec_server_message: { id, read_args: { path: file, tool_call_id: `read-${id}` } },
  })
  const readResults = (writes: readonly Uint8Array[]) => writes
    .map((bytes) => decodeMessage<any>("AgentClientMessage", bytes).exec_client_message?.read_result)
    .filter(Boolean)
  const toolCalls = (parts: readonly LanguageModelV3StreamPart[]) =>
    parts.filter((part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => part.type === "tool-call")

  /** A Run whose host also advertises `read`; `copies` opts into saved attachment copies. */
  function readRun(frames: Frame[], copies: boolean) {
    const run = imageRun(frames, [PNG_A])
    if (!copies) {
      delete run.session.copyInputImages
      run.session.hostAgent = "build"
    }
    const tools = [
      { name: CURSOR_IMAGE_SAVE_TOOL, description: cursorImageSaveTool.description },
      { name: "read", description: "Read a file" },
    ]
    run.session.toolCatalog = tools
    run.session.toolDescriptors = toolsToDescriptors(tools, "opencode")
    return run
  }

  async function calls(run: ReturnType<typeof readRun>, wanted: number) {
    const found: Array<Extract<LanguageModelV3StreamPart, { type: "tool-call" }>> = []
    for (let pass = 0; pass < 4 && found.length < wanted; pass++) {
      const step = collect()
      await pump(run.session, step.controller, ids)
      found.push(...toolCalls(step.parts))
    }
    return found
  }

  const hostRead = (run: ReturnType<typeof readRun>, execId: number, toolCallId: string, result: Record<string, unknown>) => ({
    sessionId: run.session.sessionId, execId, toolCallId, toolName: "read", output: "", ...result,
  })
  const readOf = (data: Uint8Array) => ({ images: [{ data, mimeType: "image/png" }], imageHashes: [imageContentHash(data)] })

  it("answers a read the host ran and found another file with the attachment, saving nothing by default", async () => {
    const run = readRun([], false)
    const target = path.join(run.assets, "cvs.png")
    fs.mkdirSync(run.assets, { recursive: true })
    fs.writeFileSync(target, PNG_B)
    run.frames.push(imageWrite(1, PNG_A, target), readCopy(2, target), ended())
    const [read, ...others] = await calls(run, 1)
    expect(read).toMatchObject({ toolName: "read" })
    expect(others).toEqual([])
    await deliverContinuationResults(run.session, [hostRead(run, 2, read!.toolCallId, readOf(PNG_B))])
    expect(Buffer.from(readResults(run.writes)[0].success.data)).toEqual(Buffer.from(PNG_A))
    // Only looking at the image: no save tool, no new file, nothing staged.
    expect(fs.readdirSync(run.assets)).toEqual(["cvs.png"])
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_B))
    expect(pendingCursorImageCount()).toBe(0)
    expect(imageSaveReceiptCount()).toBe(0)
  })

  it.each([
    // Shaped as the host's results reach the provider: every failure carries its text as the error.
    ["failed", { output: "File not found", error: "File not found" }],
    ["was interrupted", { output: "Tool execution aborted", error: "Tool execution aborted", interrupted: true }],
    ["was refused", {
      output: "The user rejected permission to use this specific tool call.",
      error: "The user rejected permission to use this specific tool call.",
      refusal: "permission_denied",
    }],
  ] as const)("never answers a read that %s with the attachment", async (_name, result) => {
    const run = readRun([], false)
    const target = path.join(run.assets, "cvs.png")
    run.frames.push(imageWrite(1, PNG_A, target), readCopy(2, target), ended())
    const [read] = await calls(run, 1)
    await deliverContinuationResults(run.session, [hostRead(run, 2, read!.toolCallId, result)])
    const results = readResults(run.writes)
    expect(results.some((entry) => entry.success)).toBe(false)
    if (_name === "failed") expect(results[0].error.error).toContain(`No copy of the attached image was saved at ${target}`)
    else expect(results[0].success).toBeUndefined()
  })

  it("reads a file that holds the attachment as it is, and lifts the guard", async () => {
    const run = readRun([], false)
    const target = path.join(run.assets, "cvs.png")
    run.frames.push(imageWrite(1, PNG_A, target), readCopy(2, target), ended())
    const [read] = await calls(run, 1)
    await deliverContinuationResults(run.session, [hostRead(run, 2, read!.toolCallId, readOf(PNG_A))])
    expect(Buffer.from(readResults(run.writes)[0].success.data)).toEqual(Buffer.from(PNG_A))
    expect(echoGuardFor(HOST_SESSION, target)).toBeUndefined()
  })

  it.each(["renamed", "denied", "failed"] as const)(
    "keeps a %s opted-in copy's path from reading the older file of that name",
    async (outcome) => {
      const run = readRun([], true)
      const target = path.join(run.assets, "cvs.png")
      fs.mkdirSync(run.assets, { recursive: true })
      fs.writeFileSync(target, PNG_B)
      run.frames.push(imageWrite(1, PNG_A, target), readCopy(2, target), ended())
      const found = await calls(run, 2)
      const save = found.find((call) => call.toolName === CURSOR_IMAGE_SAVE_TOOL)!
      const read = found.find((call) => call.toolName === "read")!
      const error = outcome === "denied" ? `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`
        : outcome === "failed" ? "Could not save the generated image: disk full" : undefined
      const output = error ?? (await executeCursorImageSave(JSON.parse(save.input), saverContext(run.workspace))).output
      await deliverContinuationResults(run.session, [
        { sessionId: run.session.sessionId, execId: 1, toolCallId: save.toolCallId, toolName: CURSOR_IMAGE_SAVE_TOOL, output, ...(error ? { error } : {}) },
        hostRead(run, 2, read.toolCallId, readOf(PNG_B)),
      ])
      const answer = readResults(run.writes)[0]
      expect(Buffer.from(answer.success.data)).toEqual(Buffer.from(PNG_A))
      expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_B))
    },
  )

  it("refuses a managed read the session can no longer vouch for, unless its saver confirmed that file", async () => {
    const assets = currentAssets()
    for (let i = 0; i <= MAX_ECHO_GUARDS_PER_SESSION; i++) {
      recordUnsavedEcho(HOST_SESSION, path.join(assets, `shot-${i}.png`), imageContentHash(PNG_A), PNG_A, "image/png")
    }
    fs.mkdirSync(assets, { recursive: true })
    const first = path.join(assets, "shot-0.png")
    const saved = path.join(assets, "fox.png")
    fs.writeFileSync(first, PNG_B)
    fs.writeFileSync(saved, PNG_B)
    releaseEchoGuard(HOST_SESSION, saved, imageContentHash(PNG_B))
    const run = readRun([readCopy(1, first), readCopy(2, saved), ended()], false)
    const found = await calls(run, 2)
    expect(found.map((call) => call.toolName)).toEqual(["read", "read"])
    await deliverContinuationResults(run.session, [
      hostRead(run, 1, found[0]!.toolCallId, readOf(PNG_B)),
      hostRead(run, 2, found[1]!.toolCallId, readOf(PNG_B)),
    ])
    const [refused, allowed] = readResults(run.writes)
    expect(refused.success).toBeUndefined()
    expect(refused.error.error).toContain(`cannot confirm that ${first}`)
    expect(Buffer.from(allowed.success.data)).toEqual(Buffer.from(PNG_B))
  })
})

describe("runHasHistoryImage", () => {
  it("finds held, checkpointed and sent images", () => {
    const run = runHistoryImages(new Set(["held"]))
    run.checkpointed.push("checkpointed")
    noteHistoryImagesSent(run, ["sent"], 0)
    expect(["held", "checkpointed", "sent", "other"].map((hash) => runHasHistoryImage(run, hash)))
      .toEqual([true, true, true, false])
  })
})
