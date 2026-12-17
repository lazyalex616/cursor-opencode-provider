import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { getHostCacheDirOverride, opencodeProjectDir, setHostCacheDirOverride } from "../src/context/paths.js"
import { echoGuardFor, resetEchoGuardsForTests } from "../src/echo-guard.js"
import { cursorImageSaveTool } from "../src/image-save-tool.js"
import { imageContentHash } from "../src/image-input.js"
import { clearPendingCursorImages, pendingCursorImageCount } from "../src/image-staging.js"
import { pump, resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { resetToolRequestsListedSeenForTests } from "../src/parallel-step.js"
import { CURSOR_IMAGE_SAVE_TOOL, imageMimeForPath } from "../src/protocol/generate-image.js"
import {
  noteHistoryImageCheckpoint,
  noteHistoryImagesSent,
  resetHeldHistoryImagesForTests,
  runHistoryImages,
} from "../src/protocol/sent-history-images.js"
import { toolsToDescriptors } from "../src/protocol/tools.js"
import { sessionManager, type Frame } from "../src/session.js"
import { recordFrameArrivalForTests } from "../src/transport/connect.js"
import {
  attachmentMatch,
  buildWriteEvidence,
  classifyWriteTarget,
  decideWrite,
  sniffImageMime,
  type WriteEvidenceInput,
} from "../src/write-decision.js"
import {
  SAVER_MISSING_REASON,
  SAVER_NOT_PERMITTED_REASON,
  SILENT_ECHO_REASON,
  UNSUPPORTED_BINARY_REASON,
  collectBinaryWriteFacts,
  confirmManagedTarget,
  planBinaryWrite,
  unverifiedWriteReason,
  type WritePolicy,
} from "../src/write-dispatch.js"
import protobuf from "protobufjs"
import { sessionFixture } from "./session-fixture.js"

// Decode only the observations under test, independently of the provider schema.
// Keep every result arm and the rejected path visible to exact equality checks.
const clientMessage = protobuf.parse(`
  syntax = "proto3";
  message Client { Exec exec_client_message = 2; Action conversation_action = 4; }
  message Action { bytes inject_context_action = 19; }
  message Exec { Result write_result = 3; }
  message Result { bytes success = 1; bytes permission_denied = 3; bytes error = 5; Rejected rejected = 6; }
  message Rejected { string path = 1; string reason = 2; }
`, { keepCase: true }).root.lookupType("Client")

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01)
const PNG_B = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02)
const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10)
const GIF87 = Uint8Array.from([...Buffer.from("GIF87a"), 1, 0, 1, 0])
const GIF89 = Uint8Array.from([...Buffer.from("GIF89a"), 1, 0, 1, 0])
const WEBP = Uint8Array.from([...Buffer.from("RIFF"), 0x1a, 0, 0, 0, ...Buffer.from("WEBPVP8 ")])
const RIFF_WAVE = Uint8Array.from([...Buffer.from("RIFF"), 0x1a, 0, 0, 0, ...Buffer.from("WAVEfmt ")])
const MP4 = Uint8Array.of(0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32)
const RANDOM = Uint8Array.of(0x00, 0xff, 0x13, 0x37, 0x80, 0x81)
const HASH = imageContentHash(PNG)

const ROOTS = { workspaceRoot: "/work/repo", projectDir: "/cache/opencode/project/abc" }
const ASSET = "/cache/opencode/project/abc/assets/input.png"
const SENT_AT = 3
const WRITE_AT = 7

/** An image write of PNG, by exact absolute path, to the managed assets folder, echoing this turn's attachment. */
function input(overrides: Partial<WriteEvidenceInput> = {}): WriteEvidenceInput {
  return {
    step: "absent",
    data: PNG,
    imageHash: HASH,
    requestedPath: ASSET,
    ...ROOTS,
    platform: "linux",
    correlatedCall: false,
    openGenerations: 0,
    writeArrival: WRITE_AT,
    origins: [{ hash: HASH, source: "user-turn", afterArrival: SENT_AT }],
    held: [],
    confirmManagedTarget: () => "ok",
    ...overrides,
  }
}
const decide = (overrides: Partial<WriteEvidenceInput> = {}) => decideWrite(buildWriteEvidence(input(overrides)))

describe("write decision table", () => {
  it("allows a silent candidate only for this turn's attachment named by an exact absolute managed path", () => {
    expect(decide()).toEqual({ kind: "input-echo", silentCandidate: true, reason: "this-turn-attachment-in-managed-assets" })
    expect(decide({ step: "unspecified" }).kind).toBe("input-echo")
    // What a relative path is relative to is Cursor's choice: never silent, and never verified as the copy's target.
    expect(decide({ requestedPath: "assets/input.png" }))
      .toEqual({ kind: "uncertain", silentCandidate: false, reason: "attachment-copy-unverified-target" })
  })

  it("never swallows identical bytes that a write step, a call or a generation claims", () => {
    expect(decide({ step: "generate-image" })).toEqual({ kind: "generated-image", silentCandidate: false, reason: "step-generate-image" })
    expect(decide({ correlatedCall: true })).toEqual({ kind: "explicit-write", silentCandidate: false, reason: "correlated-call" })
    expect(decide({ openGenerations: 1 })).toEqual({ kind: "generated-image", silentCandidate: false, reason: "open-generation" })
    // One of the open generations wrote it: never discard a possible output.
    expect(decide({ openGenerations: 2 })).toEqual({ kind: "generated-image", silentCandidate: false, reason: "several-generations-open" })
    expect(decide({ openGenerations: 2, correlatedCall: true }).kind).toBe("generated-image")
  })

  it("keeps unknown, conflicting and unreadable steps out of every silent path", () => {
    for (const step of ["unknown", "contradictory", "unreadable"] as const) {
      expect(decide({ step })).toEqual({ kind: "uncertain", silentCandidate: false, reason: `step-${step}` })
    }
    expect(decide({ step: "edit" })).toEqual({ kind: "uncertain", silentCandidate: false, reason: "edit-step-with-binary" })
  })

  it("does not attribute history, tool results or images sent after the write to this turn", () => {
    expect(decide({ origins: [], held: [HASH] })).toMatchObject({ kind: "uncertain", reason: "match-from-history" })
    expect(decide({ origins: [{ hash: HASH, source: "history", afterArrival: SENT_AT }] }))
      .toMatchObject({ kind: "uncertain", reason: "match-from-history" })
    expect(decide({ origins: [{ hash: HASH, source: "tool-result", afterArrival: SENT_AT }] }))
      .toMatchObject({ kind: "uncertain", reason: "match-from-tool-result" })
    expect(decide({
      origins: [{ hash: HASH, source: "tool-result", afterArrival: SENT_AT }, { hash: HASH, source: "user-turn", afterArrival: SENT_AT }],
    }).kind).toBe("input-echo")
    // An attachment sent at or after the write's arrival cannot be what the write copies.
    expect(decide({ origins: [{ hash: HASH, source: "user-turn", afterArrival: WRITE_AT }] }))
      .toMatchObject({ kind: "uncertain", reason: "uncorrelated-image" })
    expect(decide({ writeArrival: undefined })).toMatchObject({ kind: "uncertain", reason: "uncorrelated-image" })
    expect(attachmentMatch(HASH, [{ hash: HASH, source: "user-turn", afterArrival: 1 }], [HASH], 2)).toBe("user-turn")
    expect(attachmentMatch(undefined, [], [HASH], 2)).toBe("none")
  })

  it("attributes the matching image among several attachments", () => {
    const origins = [
      { hash: imageContentHash(PNG_B), source: "user-turn" as const, afterArrival: SENT_AT },
      { hash: HASH, source: "user-turn" as const, afterArrival: SENT_AT },
    ]
    expect(decide({ origins }).kind).toBe("input-echo")
    expect(decide({ data: PNG_B, imageHash: imageContentHash(PNG_B), origins }).kind).toBe("input-echo")
    expect(decide({ data: PNG_B, imageHash: imageContentHash(PNG_B), origins: origins.slice(1) }).kind).toBe("uncertain")
  })

  it("checks the requested path exactly as sent, before any remap or normalization", () => {
    expect(decide({ requestedPath: "/elsewhere/assets/input.png" }))
      .toEqual({ kind: "uncertain", silentCandidate: false, reason: "attachment-copy-unverified-target" })
    expect(decide({ requestedPath: "/work/repo/input.png" }).kind).toBe("explicit-write")
    expect(decide({ requestedPath: "input.png" })).toMatchObject({ kind: "uncertain", reason: "attachment-copy-unverified-target" })
    // Bytes this turn did not attach, so each refusal names what is wrong with the path itself.
    const suspect = (requestedPath: string) => decide({ requestedPath, origins: [] })
    expect(suspect("/cache/opencode/project/abc/assets/../assets/input.png")).toMatchObject({ reason: "target-traversal" })
    expect(suspect("/cache/opencode/project/abc/assets/sub/input.png")).toMatchObject({ reason: "target-nested" })
    expect(suspect("/cache/opencode/project/abc/assets\\input.png")).toMatchObject({ reason: "target-ambiguous" })
    expect(suspect("/cache/opencode/project/abc/assets/input.png/")).toMatchObject({ reason: "target-ambiguous" })
    expect(suspect("/cache/opencode/project/abc/assets//input.png")).toMatchObject({ reason: "target-ambiguous" })
    expect(suspect("/cache/opencode/project/abc/./assets/input.png")).toMatchObject({ reason: "target-ambiguous" })
    expect(suspect(" ")).toMatchObject({ reason: "target-empty" })
    expect(suspect("/cache/opencode/project/abc/assets/input.png\0.txt")).toMatchObject({ reason: "target-disguised" })
    expect(decide({ confirmManagedTarget: () => "link" })).toMatchObject({ kind: "uncertain", reason: "target-link" })
    expect(decide({ confirmManagedTarget: () => "unconfirmed" })).toMatchObject({ kind: "uncertain", reason: "target-unconfirmed" })
    expect(decide({ confirmManagedTarget: undefined })).toMatchObject({ kind: "uncertain", reason: "target-unconfirmed" })
  })

  it("refuses Cursor's copy of this turn's attachment aimed anywhere but the managed folder or the workspace, alike on every platform", () => {
    const refused = { kind: "uncertain", silentCandidate: false, reason: "attachment-copy-unverified-target" } as const
    for (const platform of ["linux", "darwin", "win32"] as const) {
      // A drive-relative path on Windows, an absolute path outside both roots elsewhere: refused for the same reason.
      expect(decide({ platform, requestedPath: "/elsewhere/assets/input.png" }), platform).toEqual(refused)
      expect(decide({ platform, requestedPath: "assets/input.png" }), platform).toEqual(refused)
      const facts = collectBinaryWriteFacts({
        data: PNG, requestedPath: "/elsewhere/assets/input.png", ...ROOTS, platform, step: { state: "absent" },
        correlatedCall: false, openGenerations: 0, writeArrival: WRITE_AT,
        history: { origins: [{ hash: HASH, source: "user-turn", afterArrival: SENT_AT }], held: [], checkpointed: [] } as never,
      })
      for (const copyInputImages of [false, true]) {
        expect(planBinaryWrite({
          facts, requestedPath: "/elsewhere/assets/input.png", roots: ROOTS, policy: { copyInputImages, saver: "ready" },
        }), `${platform} copies=${copyInputImages}`).toMatchObject({
          kind: "refuse", reason: unverifiedWriteReason("attachment-copy-unverified-target"), inputCopy: false,
        })
      }
    }
    // A call, a generation or a write step still claims the same bytes, and the workspace stays an explicit save.
    expect(decide({ requestedPath: "/elsewhere/assets/input.png", correlatedCall: true }).kind).toBe("explicit-write")
    expect(decide({ requestedPath: "/elsewhere/assets/input.png", step: "generate-image" }).kind).toBe("generated-image")
    expect(decide({ requestedPath: "/work/repo/input.png" }))
      .toEqual({ kind: "explicit-write", silentCandidate: false, reason: "attachment-bytes-in-workspace" })
    // Bytes this turn did not attach keep the target's own reason.
    expect(decide({ requestedPath: "/elsewhere/assets/input.png", platform: "win32", origins: [] }))
      .toMatchObject({ kind: "uncertain", reason: "target-ambiguous" })
  })

  it("looks at the disk only for a managed image target", () => {
    const seen: string[] = []
    const confirm = (absolute: string) => { seen.push(absolute); return "ok" as const }
    for (const requestedPath of ["/work/repo/a.png", "/elsewhere/a.png", "assets/a.png", "/cache/opencode/project/abc/assets/sub/a.png"]) {
      decide({ requestedPath, confirmManagedTarget: confirm })
    }
    decide({ data: undefined, imageHash: undefined, textBytes: 4, confirmManagedTarget: confirm })
    decide({ data: MP4, imageHash: imageContentHash(MP4), confirmManagedTarget: confirm })
    expect(seen).toEqual([])
    decide({ confirmManagedTarget: confirm })
    expect(seen).toEqual([ASSET])
  })

  describe("Windows paths with Windows rules", () => {
    const roots = { workspaceRoot: "C:/dev/demo", projectDir: "C:/cache/provider/project" }
    const target = (requested: string) => classifyWriteTarget(requested, roots, { platform: "win32" })
    const echo = (requestedPath: string) => decideWrite(buildWriteEvidence(input({ ...roots, platform: "win32", requestedPath })))
    const managed = "C:\\cache\\provider\\project\\assets\\input.png"

    it("never takes a drive-relative, trailing-separator or current-volume path for a managed asset", () => {
      for (const requested of [
        "C:assets/input.png",
        "C:assets\\input.png",
        "assets/input.png/",
        "assets\\input.png\\",
        "/cache/provider/project/assets/input.png",
        "\\cache\\provider\\project\\assets\\input.png",
        "C:\\cache\\provider\\project\\assets\\input.png\\",
        "C:\\cache\\provider\\project\\assets\\\\input.png",
        "C:/cache/provider/project/./assets/input.png",
      ]) {
        expect({ requested, target: target(requested) }).toEqual({ requested, target: { kind: "suspect", reason: "ambiguous" } })
        expect({ requested, decision: echo(requested).kind }).toEqual({ requested, decision: "uncertain" })
      }
    })

    it("takes only an exact drive-qualified path, in either separator style, as the managed asset", () => {
      expect(target(managed)).toEqual({ kind: "managed-asset", name: "input.png", absolute: managed })
      expect(target("C:/cache/provider/project/assets/input.png")).toEqual({ kind: "managed-asset", name: "input.png", absolute: managed })
      expect(target("c:\\cache\\provider\\project\\assets\\input.png").kind).toBe("managed-asset")
      expect(echo(managed).kind).toBe("input-echo")
      expect(target("assets\\input.png")).toEqual({ kind: "relative" })
      expect(echo("assets\\input.png")).toMatchObject({ kind: "uncertain", reason: "attachment-copy-unverified-target" })
    })

    it("refuses disguised, differently cased, traversing and device paths", () => {
      expect(target("C:\\cache\\provider\\project\\ASSETS\\input.png")).toEqual({ kind: "suspect", reason: "ambiguous" })
      expect(target(`${managed}.`)).toEqual({ kind: "suspect", reason: "disguised" })
      expect(target(`${managed} `)).toEqual({ kind: "suspect", reason: "disguised" })
      expect(target(`${managed}:hidden`)).toEqual({ kind: "suspect", reason: "disguised" })
      expect(target("C:\\cache\\provider\\project\\assets\\CON.png")).toEqual({ kind: "suspect", reason: "disguised" })
      expect(target("C:\\cache\\provider\\project\\assets\\in?put.png")).toEqual({ kind: "suspect", reason: "disguised" })
      expect(target("C:\\cache\\provider\\project\\assets\\..\\assets\\input.png")).toEqual({ kind: "suspect", reason: "traversal" })
      expect(target("\\\\?\\C:\\cache\\provider\\project\\assets\\input.png")).toEqual({ kind: "suspect", reason: "disguised" })
      expect(target("\\\\.\\pipe\\input.png")).toEqual({ kind: "suspect", reason: "disguised" })
      expect(target("C:")).toEqual({ kind: "suspect", reason: "ambiguous" })
    })

    it("places UNC and workspace paths by containment alone", () => {
      expect(target("\\\\server\\share\\assets\\input.png")).toEqual({ kind: "external", absolute: "\\\\server\\share\\assets\\input.png" })
      expect(target("C:\\dev\\demo\\a.png")).toEqual({ kind: "workspace", absolute: "C:\\dev\\demo\\a.png" })
      expect(target("c:\\DEV\\demo\\a.png").kind).toBe("workspace")
      expect(target("D:\\dev\\demo\\a.png").kind).toBe("external")
    })
  })

  it("decides each of two same-name writes on its own evidence", () => {
    const first = decide({ openGenerations: 1, origins: [] })
    const second = decide({ openGenerations: 1, origins: [], data: PNG_B, imageHash: imageContentHash(PNG_B) })
    expect(first).toEqual({ kind: "generated-image", silentCandidate: false, reason: "open-generation" })
    expect(second).toEqual(first)
    expect(decide({ step: "generate-image", data: PNG_B, imageHash: imageContentHash(PNG_B), origins: [] }).kind).toBe("generated-image")
  })

  it("keeps text as text, empty files included, and treats only a write step as an edit", () => {
    const text = (overrides: Partial<WriteEvidenceInput>) => decide({ data: undefined, imageHash: undefined, textBytes: 6, ...overrides })
    expect(buildWriteEvidence(input({ data: undefined, imageHash: undefined, textBytes: 0 })).content).toEqual({ kind: "text", bytes: 0 })
    expect(text({ textBytes: 0 })).toEqual({ kind: "text", silentCandidate: false, reason: "text-content" })
    expect(text({ step: "edit" })).toEqual({ kind: "edit-step", silentCandidate: false, reason: "step-edit" })
    expect(text({ step: "generate-image" })).toMatchObject({ kind: "uncertain", reason: "generate-step-with-text" })
    expect(text({ step: "unknown" }).kind).toBe("uncertain")
  })

  it("names an image by its bytes, never by its extension", () => {
    expect([PNG, JPEG, GIF87, GIF89, WEBP].map(sniffImageMime)).toEqual(["image/png", "image/jpeg", "image/gif", "image/gif", "image/webp"])
    for (const data of [MP4, RANDOM, RIFF_WAVE, Uint8Array.from(Buffer.from("GIF88a")), Uint8Array.of(0x89, 0x50)]) {
      expect(sniffImageMime(data)).toBeUndefined()
    }
    // The extension fallback that staged video as PNG stays out of every decision.
    expect(imageMimeForPath("/work/repo/clip.mp4", MP4)).toBe("image/png")
    for (const data of [MP4, RANDOM, RIFF_WAVE]) {
      const hash = imageContentHash(data)
      expect(decide({ data, imageHash: hash, origins: [{ hash, source: "user-turn", afterArrival: SENT_AT }] }))
        .toEqual({ kind: "unsupported-binary", silentCandidate: false, reason: "not-a-supported-image" })
    }
    // A forged extension: JPEG bytes named .png and PNG bytes named .mp4 are images by their bytes.
    const jpegHash = imageContentHash(JPEG)
    expect(buildWriteEvidence(input({ data: JPEG, imageHash: jpegHash })).content).toEqual({ kind: "image", mime: "image/jpeg", bytes: JPEG.length })
    expect(decide({ data: JPEG, imageHash: jpegHash, origins: [{ hash: jpegHash, source: "user-turn", afterArrival: SENT_AT }] }).kind)
      .toBe("input-echo")
    expect(decide({ requestedPath: "/work/repo/clip.mp4", origins: [] }).kind).toBe("explicit-write")
    expect(decide({ requestedPath: "/cache/opencode/project/abc/assets/clip.png", data: MP4, imageHash: imageContentHash(MP4) }).kind)
      .toBe("unsupported-binary")
  })
})

const POLICY: WritePolicy = { copyInputImages: false, saver: "ready" }

function plan(overrides: Partial<WriteEvidenceInput> = {}, policy: Partial<WritePolicy> = {}) {
  const evidenceInput = input(overrides)
  const evidence = buildWriteEvidence(evidenceInput)
  return planBinaryWrite({
    facts: { evidence, decision: decideWrite(evidence), hash: evidenceInput.imageHash ?? "" },
    requestedPath: evidenceInput.requestedPath,
    roots: ROOTS,
    policy: { ...POLICY, ...policy },
  })
}

describe("the action for a decided binary write", () => {
  it("skips only the evidence-complete attachment echo, without a host step, when copies are off", () => {
    expect(plan()).toMatchObject({ kind: "silent-echo", target: ASSET, hash: HASH, mime: "image/png" })
    expect(plan({}, { copyInputImages: true })).toMatchObject({ kind: "save-image", target: ASSET, inputCopy: true })
    expect(plan({}, { copyInputImages: true, editsBlocked: "plan mode" })).toMatchObject({ kind: "refuse", reason: "plan mode", inputCopy: true })
    expect(plan({}, { copyInputImages: true, saver: "missing" })).toMatchObject({ kind: "refuse", reason: SAVER_MISSING_REASON })
    expect(plan({}, { copyInputImages: true, saver: "not-permitted" })).toMatchObject({ kind: "refuse", reason: SAVER_NOT_PERMITTED_REASON })
  })

  it("saves generated and explicit images through the saver, and nowhere a suspect path points", () => {
    expect(plan({ step: "generate-image", requestedPath: "/elsewhere/assets/fox.png" }))
      .toMatchObject({ kind: "save-image", target: path.join(path.resolve(ROOTS.projectDir), "assets", "fox.png"), inputCopy: false })
    expect(plan({ requestedPath: "/work/repo/copy.png" })).toMatchObject({ kind: "save-image", target: "/work/repo/copy.png" })
    expect(plan({ step: "generate-image", requestedPath: "/cache/opencode/project/abc/assets/../../../etc/fox.png" }))
      .toMatchObject({ kind: "save-image", target: path.join(path.resolve(ROOTS.projectDir), "assets", "fox.png") })
    expect(plan({ step: "generate-image", requestedPath: "/cache/opencode/project/abc/assets/x/.." }))
      .toMatchObject({ kind: "save-image", target: path.join(path.resolve(ROOTS.projectDir), "assets", "generated-image.png") })
    expect(plan({ step: "generate-image" }, { saver: "missing" })).toMatchObject({ kind: "refuse", reason: SAVER_MISSING_REASON })
  })

  it("refuses unsupported bytes and unverified writes explicitly, naming no path", () => {
    const refusals = [
      plan({ data: MP4, imageHash: imageContentHash(MP4) }),
      plan({ origins: [], held: [HASH] }),
      plan({ step: "contradictory" }),
      plan({ requestedPath: "/cache/opencode/project/abc/assets/sub/input.png", origins: [] }),
      plan({ requestedPath: "/cache/opencode/project/abc/assets/sub/input.png" }),
    ]
    expect(refusals.map((item) => item.kind)).toEqual(["refuse", "refuse", "refuse", "refuse", "refuse"])
    expect(refusals.map((item) => item.kind === "refuse" && item.reason)).toEqual([
      UNSUPPORTED_BINARY_REASON,
      unverifiedWriteReason("match-from-history"),
      unverifiedWriteReason("step-contradictory"),
      unverifiedWriteReason("target-nested"),
      unverifiedWriteReason("attachment-copy-unverified-target"),
    ])
    for (const reason of [...refusals.map((item) => item.kind === "refuse" ? item.reason : ""), SILENT_ECHO_REASON]) {
      expect(reason).not.toContain("/cache")
      expect(reason).not.toContain("/work")
    }
  })
})

describe("confirming a managed target on disk", () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
  const projectDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-managed-target-"))
    dirs.push(dir)
    return dir
  }

  it("accepts a missing or plain assets folder and file, and nothing else", () => {
    const dir = projectDir()
    const assets = path.join(dir, "assets")
    expect(confirmManagedTarget(path.join(assets, "a.png"))).toBe("ok")
    fs.mkdirSync(assets)
    expect(confirmManagedTarget(path.join(assets, "a.png"))).toBe("ok")
    fs.writeFileSync(path.join(assets, "a.png"), PNG)
    expect(confirmManagedTarget(path.join(assets, "a.png"))).toBe("ok")
    fs.mkdirSync(path.join(assets, "b.png"))
    expect(confirmManagedTarget(path.join(assets, "b.png"))).toBe("unconfirmed")
  })

  it("refuses an assets folder that is a link", () => {
    const dir = projectDir()
    const elsewhere = path.join(dir, "elsewhere")
    fs.mkdirSync(elsewhere)
    fs.symlinkSync(elsewhere, path.join(dir, "assets"), "junction")
    expect(confirmManagedTarget(path.join(dir, "assets", "a.png"))).toBe("link")
  })
})

// Hand-built frames for the pump: AgentServerMessage{exec_server_message{id, write_args{path, file_text?, file_bytes}}}.
function varint(value: number): number[] {
  const out: number[] = []
  let n = value
  do {
    let byte = n & 0x7f
    n >>>= 7
    if (n > 0) byte |= 0x80
    out.push(byte)
  } while (n > 0)
  return out
}
const ld = (field: number, bytes: number[]) => [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes]
const writeFrame = (id: number, file: string, data: Uint8Array, extra: number[] = []): Frame => ({
  flags: 0,
  payload: Uint8Array.from(ld(2, [0x08, id, ...ld(3, [...ld(1, [...Buffer.from(file)]), ...extra, ...ld(5, [...data])])])),
})

describe("the pump routes binary writes through one decision", () => {
  const dirs: string[] = []
  let previousCache: string | undefined
  afterEach(async () => {
    await settleRunSavesForTests()
    sessionManager.dispose()
    clearPendingCursorImages()
    resetToolRequestsListedSeenForTests()
    resetTurnStateForTests()
    resetHeldHistoryImagesForTests()
    resetEchoGuardsForTests()
    setHostCacheDirOverride(previousCache)
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  async function pumpWrite(
    file: (workspace: string) => string,
    attach: (history: ReturnType<typeof runHistoryImages>) => void,
    options: { saver?: "real" | "lookalike" | "none"; copyInputImages?: boolean; frame?: (file: string) => Frame } = {},
  ) {
    previousCache = getHostCacheDirOverride()
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-write-decision-cache-"))
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-write-decision-ws-"))
    dirs.push(cache, workspace)
    setHostCacheDirOverride(cache)
    const history = runHistoryImages()
    attach(history)
    const frame = (options.frame ?? ((target: string) => writeFrame(1, target, PNG)))(file(workspace))
    recordFrameArrivalForTests(frame)
    const queue: Frame[] = [frame]
    const iterator: AsyncIterator<Frame> = {
      next: async () => {
        const value = queue.shift()
        return value ? { done: false, value } : { done: true, value: undefined }
      },
    }
    const writes: Uint8Array[] = []
    const saver = options.saver ?? "real"
    const tools = saver === "none" ? [] : [{
      name: CURSOR_IMAGE_SAVE_TOOL,
      description: saver === "real" ? cursorImageSaveTool.description : "Save an image",
    }]
    const parts: LanguageModelV3StreamPart[] = []
    const session = sessionFixture({
      sessionId: "write-decision-pump", conversationId: "write-decision-conversation", openCodeSessionId: "ses_write_decision",
      stream: {
        write(data) { writes.push(data) }, end() {}, destroy() {}, isClosed: () => false,
        onTerminal: () => () => {},
        frames: () => ({ [Symbol.asyncIterator]: () => iterator }),
      },
      frames: iterator, pending: new Map(), displayToolCalls: new Map(),
      nextBridgedExecId: 900_000, blobs: new Map(), toolCatalog: tools,
      toolDescriptors: toolsToDescriptors(tools, "opencode"),
      requestContext: { env: { workspace_paths: [workspace] } },
      allowTools: true, pumpActive: false, heartbeat: null, historyImages: history,
      ...(options.copyInputImages ? { copyInputImages: true } : {}),
      usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    })
    const controller = {
      desiredSize: 1, close() {}, enqueue(part: LanguageModelV3StreamPart) { parts.push(part) }, error(error: unknown) { throw error },
    } as ReadableStreamDefaultController<LanguageModelV3StreamPart>
    // A fake Run that ends without turn_ended leaves the turn's decisions to read.
    const ended = await pump(session, controller, { textId: "text", reasoningId: "reasoning" })
      .then(() => undefined, (error: unknown) => error)
    const messages = writes.map(bytes => clientMessage.toObject(clientMessage.decode(bytes)))
    const results = messages
      .map((message) => message.exec_client_message?.write_result as Record<string, any> | undefined)
      .filter((result): result is Record<string, any> => !!result)
    const saveCalls = parts.filter((part) => part.type === "tool-call" && part.toolName === CURSOR_IMAGE_SAVE_TOOL)
    return { decisions: session.frameEvents?.decisions ?? [], results, messages, saveCalls, ended, session, workspace }
  }

  const managedAsset = (workspace: string) => path.join(opencodeProjectDir(workspace), "assets", "input.png")

  it("refuses a history-only echo without a path, a host step or a file", async () => {
    // A fully qualified path outside both roots on this platform.
    const { decisions, results, saveCalls } = await pumpWrite(() => path.resolve("/elsewhere/assets/input.png"), (history) => {
      ;(history.checkpointed as string[]).push(HASH)
    })
    expect(decisions).toEqual([{ execId: 1, kind: "uncertain", reason: "uncorrelated-image" }])
    expect(results).toEqual([{ rejected: { reason: unverifiedWriteReason("uncorrelated-image") } }])
    expect(saveCalls).toEqual([])
    expect(pendingCursorImageCount()).toBe(0)
  })

  it("skips this turn's attachment echoed into managed assets: no host step, no file, no path, and a read guard", async () => {
    const { decisions, results, saveCalls, messages, workspace, ended } = await pumpWrite(
      managedAsset,
      (history) => noteHistoryImagesSent(history, [HASH], 0, "user-turn"),
    )
    expect(ended).toMatchObject({ code: "CURSOR_STREAM_CLOSED_EARLY" })
    expect(decisions).toEqual([{ execId: 1, kind: "input-echo", reason: "this-turn-attachment-in-managed-assets" }])
    expect(results).toEqual([{ rejected: { reason: SILENT_ECHO_REASON } }])
    expect(saveCalls).toEqual([])
    expect(fs.existsSync(managedAsset(workspace))).toBe(false)
    expect(messages.some((message) => message.conversation_action?.inject_context_action)).toBe(true)
    expect(echoGuardFor("ses_write_decision", managedAsset(workspace))).toMatchObject({ hash: HASH })
  })

  it("still knows this turn's attachment after a checkpoint took it", async () => {
    const { decisions } = await pumpWrite(managedAsset, (history) => {
      noteHistoryImagesSent(history, [HASH], 0, "user-turn")
      noteHistoryImageCheckpoint(history, "ses_write_decision", "write-decision-conversation", Uint8Array.of(1), 1)
      expect(history.sent).toEqual([])
    })
    expect(decisions).toMatchObject([{ kind: "input-echo" }])
  })

  it("hands an opted-in copy to the real saver and answers nothing before its result", async () => {
    const { results, saveCalls, session } = await pumpWrite(
      managedAsset,
      (history) => noteHistoryImagesSent(history, [HASH], 0, "user-turn"),
      { copyInputImages: true },
    )
    expect(saveCalls).toHaveLength(1)
    expect(results).toEqual([])
    expect(session.pending.get(1)).toMatchObject({ answered: true, toolName: CURSOR_IMAGE_SAVE_TOOL })
    expect(pendingCursorImageCount()).toBe(1)
  })

  it.each(["lookalike", "none"] as const)("gives a %s saver no handle and refuses the write", async (saver) => {
    const { results, saveCalls } = await pumpWrite(
      (workspace) => path.join(workspace, "copy.png"),
      () => {},
      { saver },
    )
    expect(saveCalls).toEqual([])
    expect(results).toEqual([{ rejected: { reason: SAVER_MISSING_REASON } }])
    expect(pendingCursorImageCount()).toBe(0)
  })

  it("lets file bytes win over file text in one write, as Cursor's executor does", async () => {
    const { decisions, saveCalls } = await pumpWrite(
      (workspace) => path.join(workspace, "both.png"),
      () => {},
      { frame: (target) => writeFrame(1, target, PNG, ld(2, [...Buffer.from("text that loses")])) },
    )
    expect(decisions).toEqual([{ execId: 1, kind: "explicit-write", reason: "workspace-target" }])
    expect(saveCalls).toHaveLength(1)
  })

  it("refuses MP4 bytes written under a .png name without staging them", async () => {
    const { results, saveCalls } = await pumpWrite(
      (workspace) => path.join(workspace, "clip.png"),
      () => {},
      { frame: (target) => writeFrame(1, target, MP4) },
    )
    expect(results).toEqual([{ rejected: { reason: UNSUPPORTED_BINARY_REASON } }])
    expect(saveCalls).toEqual([])
    expect(pendingCursorImageCount()).toBe(0)
  })

  it("refuses conflicting part_of_another_tool_call values rather than guess", async () => {
    const steps = [0xc8, 0x3e, 0x01, 0xc8, 0x3e, 0x02]
    const { decisions, results } = await pumpWrite(
      managedAsset,
      (history) => noteHistoryImagesSent(history, [HASH], 0, "user-turn"),
      { frame: (target) => writeFrame(1, target, PNG, steps) },
    )
    expect(decisions).toEqual([{ execId: 1, kind: "uncertain", reason: "step-contradictory" }])
    expect(results).toEqual([{ rejected: { reason: unverifiedWriteReason("step-contradictory") } }])
  })

  it("saves a 1001 = 1 write as a generated image even when its bytes equal this turn's attachment", async () => {
    const { decisions, saveCalls, session } = await pumpWrite(
      managedAsset,
      (history) => noteHistoryImagesSent(history, [HASH], 0, "user-turn"),
      { frame: (target) => writeFrame(1, target, PNG, [0xc8, 0x3e, 0x01]) },
    )
    expect(decisions).toEqual([{ execId: 1, kind: "generated-image", reason: "step-generate-image" }])
    expect(saveCalls).toHaveLength(1)
    expect(session.pending.get(1)?.answered).toBeUndefined()
  })
})

describe("collected facts", () => {
  it("never looks at disk for a target that is not a managed image", () => {
    let looked = 0
    const facts = collectBinaryWriteFacts({
      data: PNG, requestedPath: "\\\\server\\share\\a.png", ...ROOTS, step: { state: "absent" }, correlatedCall: false,
      openGenerations: 0, writeArrival: WRITE_AT, history: undefined, platform: "win32", confirm: () => { looked++; return "ok" },
    })
    expect(facts.evidence.target.kind).toBe("external")
    expect(looked).toBe(0)
  })
})
