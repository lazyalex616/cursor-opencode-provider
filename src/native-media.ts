/** Byte-preserving agent.v1 attachment transport. No file or network I/O. */
import { UnsupportedFunctionalityError, type LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { attachmentCaps, attachmentLimits, MAX_INLINE_VIDEO_BYTES, type AttachmentCaps } from "./attachment-limits.js"
import { canForwardCursorImages } from "./model-metadata.js"
import { hostTailNote } from "./prompt-history.js"
import { asRecord, stringOrEmpty } from "./values.js"

export type NativeMediaOptions = Readonly<AttachmentCaps> & {
  /** Wire model ids, or prefixes ending in `*`, that receive the original PDF. */
  readonly pdfModels?: readonly string[]
  /** Permit the packaged Grok Build reader for authorized OpenCode PDF reads. */
  readonly pdfPages?: boolean
  /** Wire model ids, or prefixes ending in `*`, that receive inline video. */
  readonly videoModels?: readonly string[]
  /** Per-plugin published inventory. Never taken directly from plugin settings. */
  readonly videoInputClaims?: ReadonlyMap<string, boolean>
  /** Optional hint to Grok Build for the original video. No resampling is done locally. */
  readonly videoFps?: number
  /**
   * Longest range `cursor_watch_video` attaches to the conversation of a model
   * with video input; a longer one gets a separate request. 0 never attaches.
   */
  readonly videoInjectSeconds?: number
  /** Capture every explicitly attached image before OpenCode's normalizer. */
  readonly originalImages?: boolean
  /** Let a Cursor turn request a verified local path for a user-supplied image. */
  readonly imagePaths?: boolean
  readonly generatedVideo?: boolean
  /** Limit file evaluation to native read and save channels in an isolated preview. */
  readonly restrictAttachmentTools?: boolean
}

/** What the OpenCode 2 plugin enables when its `nativeMedia` option is absent. */
export const DEFAULT_NATIVE_MEDIA: NativeMediaOptions = Object.freeze({
  pdfModels: Object.freeze(["gpt-6.3-astra*", "gemini-*"]),
  pdfPages: true,
  videoModels: Object.freeze(["gemini-*"]),
  imagePaths: true,
  generatedVideo: true,
  restrictAttachmentTools: false,
})

// Each of these wire IDs read both an original document's text and an
// image-only page with OpenCode's authorized PDF page reader. The original
// file alone does not establish that the service can expose a scan.
const PAGE_READER_MODELS = [
  "auto-smart", "composer-2.5", "grok-4.6", "grok-4.7",
  "claude-haiku-4-5", "claude-haiku-5-5", "claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6",
  "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-astra", "gpt-6-luna", "gpt-6-sol",
  "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol",
  "muse-ember-1.1", "muse-spark-1.3", "muse-wonder-1.0",
] as const

export type NativeAccess = { pdf: boolean; pdfPages?: boolean; video: boolean; generatedVideo: boolean }
export type NativeDocument = { data: Uint8Array; mimeType: "application/pdf"; filename: string }
export type NativeVideo = { data: Uint8Array; mimeType: "video/mp4" | "video/webm"; filename: string; fps?: number }
export { MAX_INLINE_VIDEO_BYTES }
export const MAX_INLINE_VIDEOS = 5

export const VIDEO_OPTION = "cursorSelectedVideos"
export const GENERATION_OPTION = "cursorNativeGeneration"
const MEDIA_SLOT = /^\[cursor-(video|image|pdf):[0-9a-f-]{36}\]$/

/** An exact wire id, or a non-empty prefix followed by one trailing `*`. */
const MODEL_PATTERN = /^[a-zA-Z0-9_.-]+\*?$/

export function modelMatches(patterns: readonly string[] | undefined, wireId: string): boolean {
  return !!wireId && patterns?.some(pattern => pattern.endsWith("*")
    ? wireId.startsWith(pattern.slice(0, -1))
    : pattern === wireId) === true
}

/**
 * Absent (or `true`) selects `DEFAULT_NATIVE_MEDIA`; `false` turns native media
 * off. An object overrides only the fields it sets. A result that enables
 * nothing is `undefined`.
 */
export function parseNativeMedia(value: unknown, readerInstalled?: boolean): NativeMediaOptions | undefined {
  if (value === false) return
  const options = asRecord(value) ?? {}
  const defaults = DEFAULT_NATIVE_MEDIA
  const list = (v: unknown, fallback: readonly string[] | undefined): string[] => Array.isArray(v)
    ? v.filter((s): s is string => typeof s === "string" && MODEL_PATTERN.test(s)) : [...fallback ?? []]
  const flag = (v: unknown, fallback: boolean | undefined): boolean => typeof v === "boolean" ? v : fallback === true
  const pdfModels = list(options.pdfModels, defaults.pdfModels)
  const pdfPages = readerInstalled !== false && flag(options.pdfPages, defaults.pdfPages)
  if (readerInstalled && pdfPages && !Array.isArray(options.pdfModels)) pdfModels.push(...PAGE_READER_MODELS)
  const videoModels = list(options.videoModels, defaults.videoModels)
  const originalImages = options.originalImages === true
  const generatedVideo = flag(options.generatedVideo, defaults.generatedVideo)
  const imagePaths = flag(options.imagePaths, defaults.imagePaths)
  const caps = attachmentCaps(options)
  if (pdfModels.length || videoModels.length || generatedVideo || imagePaths || originalImages || Object.keys(caps).length) {
    return { ...caps, pdfModels, pdfPages, videoModels, imagePaths, generatedVideo,
      ...(originalImages ? { originalImages: true } : {}),
      // Reject an invalid setting only on a video turn. Plugin setup must still expose the other models.
      ...(options.videoFps !== undefined ? { videoFps: typeof options.videoFps === "number" ? options.videoFps : NaN } : {}),
      ...(typeof options.videoInjectSeconds === "number" && options.videoInjectSeconds >= 0
        ? { videoInjectSeconds: options.videoInjectSeconds } : {}),
      restrictAttachmentTools: flag(options.restrictAttachmentTools, defaults.restrictAttachmentTools) }
  }
}

export function nativeAccess(options: NativeMediaOptions | undefined, wireId: string): NativeAccess {
  const pdf = modelMatches(options?.pdfModels, wireId)
  return {
    pdf,
    pdfPages: options?.pdfPages === true && pdf,
    video: options?.videoInputClaims?.get(wireId) ?? modelMatches(options?.videoModels, wireId),
    generatedVideo: options?.generatedVideo === true,
  }
}

/** Every local media rejection starts with this, so a later turn can recognize and drop the rejected request. */
export const MEDIA_REJECTION_PREFIX = "Grok Build attachment rejected: "

export const VIDEO_UNVERIFIED_NOTICE =
  "Grok Build did not confirm the original video in this turn's checkpoint. Treat the video analysis as unverified."

export function rejectMedia(message: string): never {
  throw new UnsupportedFunctionalityError({ functionality: "native attachment", message: MEDIA_REJECTION_PREFIX + message })
}

const unsupported = rejectMedia

function nameOf(file: { filename?: unknown; name?: unknown }, extension: string, number: number): string {
  const base = stringOrEmpty(file.filename ?? file.name).split(/[\\/]/).at(-1) || ""
  const stem = base.replace(/\.[^.]*$/, "").replace(/[^\p{L}\p{N}._ -]/gu, "_").trim().slice(0, 72)
  const unsafe = /^[. ]*$/.test(stem) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)
  return `${unsafe ? `attachment-${number}` : stem}.${extension}`
}

// Accept only bytes supplied by the host. In particular, a model-supplied URL or
// path must never cause this adapter to read a resource on its own.
function inlineBytes(source: unknown, mime: string, remaining: number): Uint8Array {
  if (source instanceof Uint8Array) {
    if (!source.length || source.length > remaining) return unsupported("Empty or oversized Grok Build attachment")
    return source
  }
  const uri = source instanceof URL && source.protocol === "data:" ? source.href : source
  if (typeof uri !== "string") return unsupported("Grok Build requires inline attachment bytes")
  const prefix = `data:${mime};base64,`
  const data = uri.startsWith(prefix) ? uri.slice(prefix.length) : uri
  if (!data.length || data.length > 4 * Math.ceil(remaining / 3) || /[^A-Za-z0-9+/=]/.test(data)) {
    return unsupported("Invalid or oversized Grok Build attachment; only inline bytes are supported")
  }
  const bytes = Buffer.from(data, "base64")
  if (!bytes.length || bytes.length > remaining || bytes.toString("base64") !== data) {
    return unsupported("Invalid or oversized Grok Build attachment")
  }
  return bytes
}

export function isPdf(data: Uint8Array): boolean {
  return data.length >= 5 && Buffer.from(data.buffer, data.byteOffset, 5).toString("latin1") === "%PDF-"
}

/** Inspect the outer ISO BMFF box boundaries without decoding or transcoding any stream. */
export function isMp4(data: Uint8Array): boolean {
  if (data.length < 32) return false
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  let movie = false
  let payload = false
  let offset = 0
  for (let count = 0; offset < bytes.length; count++) {
    if (count >= 65536 || offset + 8 > bytes.length) return false
    const type = bytes.toString("latin1", offset + 4, offset + 8)
    let size = bytes.readUInt32BE(offset)
    let header = 8
    if (size === 1) {
      if (offset + 16 > bytes.length) return false
      header = 16
      size = Number(bytes.readBigUInt64BE(offset + 8))
    } else if (size === 0) size = bytes.length - offset
    if (size < header || size > bytes.length - offset) return false
    if (offset === 0 && (type !== "ftyp" || size < header + 8)) return false
    if (type === "moov" && size > header) movie = true
    if (type === "mdat" && size > header) payload = true
    offset += size
  }
  return movie && payload
}

export function isPdfPart(value: unknown): boolean {
  const part = asRecord(value)
  return !!part && (part.type === "file" || part.type === "file-data" || part.type === "media")
    && (part.mediaType ?? part.mime) === "application/pdf"
}

export function readPdfPart(value: unknown, limit: number): Uint8Array {
  const part = asRecord(value)
  if (!part || !isPdfPart(part)) return unsupported("Expected a PDF attachment")
  const data = inlineBytes(part.data ?? part.uri ?? part.url, "application/pdf", limit)
  if (!isPdf(data)) return unsupported("Invalid PDF header")
  return data
}

export function readVideoPart(file: Record<string, unknown>, limit: number, ceiling = MAX_INLINE_VIDEO_BYTES): NativeVideo {
  const mimeType = file.mediaType
  if (mimeType !== "video/mp4" && mimeType !== "video/webm") return unsupported("Only inline MP4 and WebM are supported")
  const data = inlineBytes(file.data, mimeType, Math.min(MAX_INLINE_VIDEO_BYTES, ceiling, limit))
  const head = Buffer.from(data.buffer, data.byteOffset, Math.min(4096, data.length))
  if (mimeType === "video/mp4" ? !isMp4(data) : head.length < 8 || head.readUInt32BE(0) !== 0x1a45dfa3 || !head.includes("webm")) {
    return unsupported("Video container does not match the declared format")
  }
  return { data, mimeType, filename: nameOf(file, mimeType === "video/mp4" ? "mp4" : "webm", 1) }
}

export type NativeSelection = { documents: NativeDocument[]; videos: NativeVideo[]; bytes: number }

/** Trailing user messages only. A tool continuation may also end in system notes. */
export function userBatchStart(prompt: readonly { role: string }[]): number {
  let first = prompt.length
  while (first && (prompt[first - 1]?.role === "user" || prompt[first - 1]?.role === "system")) first--
  return first
}

/** Restore the original per-message order before retry identity, history or Run
 * construction. The generic OpenCode ai-sdk adapter discards user-part metadata.
 * Neither transport labels nor the JSON carrier belong in a Cursor prompt. */
export function restoreSelectedVideos(
  call: LanguageModelV3CallOptions, wireId: string, options: NativeMediaOptions | undefined,
): LanguageModelV3CallOptions {
  const cursor = call.providerOptions?.cursor
  if (!cursor || cursor[VIDEO_OPTION] === undefined) {
    if (options && call.prompt.slice(userBatchStart(call.prompt)).some(message =>
      message.role === "user" && message.content.some(part => part.type === "text" && MEDIA_SLOT.test(part.text)))) {
      return unsupported("The host dropped the inline Grok Build media data")
    }
    return call
  }
  const { [VIDEO_OPTION]: value, ...rest } = cursor
  const input = asRecord(value)
  const files = input?.files
  if (!options || input?.model !== wireId || !Array.isArray(files) || !files.length) {
    return unsupported("Media selection does not belong to this Grok Build request")
  }
  let next = 0
  let videos = 0
  const access = nativeAccess(options, wireId)
  const first = userBatchStart(call.prompt)
  const prompt = call.prompt.map((message, i) => {
    if (i < first || message.role !== "user" || hostTailNote(message)) return message
    const content = message.content.map(part => {
      if (part.type !== "text" || !MEDIA_SLOT.test(part.text)) return part
      const file = asRecord(files[next++])
      const mime = file?.mediaType
      const allowed = part.text.startsWith("[cursor-video:")
        ? access.video && ++videos <= MAX_INLINE_VIDEOS && (mime === "video/mp4" || mime === "video/webm")
        : part.text.startsWith("[cursor-pdf:") ? access.pdf && mime === "application/pdf"
        : canForwardCursorImages(wireId) && typeof mime === "string" && /^image\/(png|jpeg|webp|gif)$/.test(mime)
      if (!file || file.slot !== part.text || typeof file.data !== "string" || typeof file.filename !== "string"
        || !allowed || typeof mime !== "string") {
        return unsupported("The host changed the inline Grok Build media selection")
      }
      return { type: "file" as const, filename: file.filename, mediaType: mime, data: file.data }
    })
    return { ...message, content }
  })
  if (next !== files.length) return unsupported("Missing inline Grok Build media part")
  return { ...call, prompt, providerOptions: { ...call.providerOptions, cursor: rest } }
}

/** Only this turn's user attachments. Tool outputs have their own exec owner;
 * earlier uploads belong to Cursor's checkpoint. Never resend them on a resume. */
export function nativeSelection(
  prompt: LanguageModelV3CallOptions["prompt"],
  access: NativeAccess,
  limits = attachmentLimits(),
  videoFps?: unknown,
): NativeSelection {
  const result: NativeSelection = { documents: [], videos: [], bytes: 0 }
  for (const message of prompt.slice(userBatchStart(prompt))) {
    if (message.role !== "user" || hostTailNote(message)) continue
    for (const part of message.content) {
      if (part.type !== "file") continue
      if (isPdfPart(part)) {
        if (!access.pdf) return unsupported("PDF transfer is not enabled for this Grok Build model")
        if (result.documents.length >= 16) return unsupported("Too many PDF attachments in one Grok Build turn")
        const data = readPdfPart(part, limits.maxAttachmentBytes - result.bytes)
        result.documents.push({ data, mimeType: "application/pdf", filename: nameOf(part, "pdf", result.documents.length + 1) })
        result.bytes += data.length
      } else if (part.mediaType.startsWith("video/")) {
        if (!access.video) return unsupported("Inline video is not enabled for this Grok Build model")
        if (result.videos.length >= MAX_INLINE_VIDEOS) return unsupported("Too many inline videos in one Grok Build turn")
        const video = readVideoPart({ ...part }, limits.maxAttachmentBytes - result.bytes, limits.maxInlineVideoBytes)
        if (videoFps !== undefined) {
          if (typeof videoFps !== "number" || !Number.isFinite(videoFps) || videoFps < 0.25 || videoFps > 20) {
            return unsupported("videoFps must be a number between 0.25 and 20.")
          }
          video.fps = videoFps
        }
        result.videos.push(video)
        result.bytes += video.data.length
      }
    }
  }
  return result
}
