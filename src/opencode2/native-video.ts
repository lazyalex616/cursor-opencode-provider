import { randomUUID } from "node:crypto"
import { attachmentLimits, HOST_INLINE_BYTES, USER_ATTACHMENTS } from "../attachment-limits.js"
import { MAX_INLINE_VIDEOS, readVideoPart, rejectMedia, userBatchStart, VIDEO_OPTION } from "../native-media.js"
import { canForwardCursorImages, cursorModelReadsImages } from "../model-metadata.js"
import { CURSOR_PROVIDER_ID } from "../shared.js"
import { hostTailNote } from "../prompt-history.js"
import { asRecord } from "../values.js"
import type { SessionContext } from "./types.js"

/**
 * The host filters video and trims large images. New PDF parts above its
 * inline limit are plain objects, not host Media.Asset instances. Carry all
 * three through the same per-call option and validate again before Run.
 * Never put file data in text, config, request headers or a process-wide store.
 */
export function selectTurnVideos(event: SessionContext, model: string, limits = attachmentLimits(), video = true, pdf = false): void {
  if (event.model.providerID !== CURSOR_PROVIDER_ID) return
  const files: { slot: string; mediaType: string; filename: string; data: string }[] = []
  let remaining = limits.maxAttachmentBytes
  let videos = 0
  const start = userBatchStart(event.messages)
  const messages = event.messages.slice()
  let encodedImages = 0
  let originalImage = false
  let inlineBytes = 0
  for (const message of messages.slice(start)) {
    if (message.role !== "user" || !Array.isArray(message.content) || hostTailNote(message)) continue
    const sources = asRecord(asRecord(message.metadata)?.[USER_ATTACHMENTS])?.sources
    if (Array.isArray(sources) && sources.some(source => {
      const mime = asRecord(source)?.mime
      return typeof mime === "string" && mime.startsWith("image/")
    })) originalImage = true
    for (const part of message.content) {
      if (part?.type !== "media") continue
      const mime = part.media?.mediaType
      if (typeof mime !== "string" || !/^(?:image\/|video\/|application\/pdf$)/.test(mime)) continue
      const source = part.media.source
      const size = source?.type === "base64" && typeof source.data === "string"
        ? Buffer.byteLength(source.data, "base64")
        : source?.type === "bytes" && source.data instanceof Uint8Array ? source.data.byteLength : undefined
      if (size === undefined) continue
      // Reserve all current inline parts, including the smaller images and
      // PDFs that stay on the host path. History uses only the Run remainder.
      inlineBytes += size
      if (inlineBytes > limits.maxAttachmentBytes) {
        rejectMedia(`Current attachments exceed the shared limit of ${limits.maxAttachmentBytes} bytes.`)
      }
      if (mime.startsWith("image/")) encodedImages += Math.ceil(size / 3) * 4
    }
  }
  // OpenCode may drop media for models not yet advertised as image-capable.
  const carryImages = canForwardCursorImages(model) &&
    (originalImage || encodedImages > 25 * 1024 * 1024 || !cursorModelReadsImages(model))
  for (let i = start; i < messages.length; i++) {
    const message = messages[i]
    if (message?.role !== "user" || !Array.isArray(message.content) || hostTailNote(message)) continue
    const content = message.content.map((part: unknown) => {
      const item = asRecord(part)
      if (item?.type !== "media") return part
      const asset = asRecord(item.media)
      const mediaType = asset?.mediaType
      if (typeof mediaType !== "string") return part
      const isVideo = mediaType.startsWith("video/")
      const isPdf = mediaType === "application/pdf" && pdf
      if (!isPdf && (isVideo ? !video : !carryImages || !mediaType.startsWith("image/"))) return part
      const source = asRecord(asset?.source)
      if (source?.type !== "bytes" && source?.type !== "base64") rejectMedia("Grok Build requires inline file data")
      if (isVideo && ++videos > MAX_INLINE_VIDEOS) rejectMedia("Too many inline videos in one Grok Build turn")
      const size = typeof source.data === "string" ? Buffer.byteLength(source.data, "base64")
        : source.data instanceof Uint8Array ? source.data.byteLength : 0
      if (isPdf && size <= HOST_INLINE_BYTES) return part
      const kind = isVideo ? "video" : isPdf ? "pdf" : "image"
      const max = isVideo ? Math.min(remaining, limits.maxInlineVideoBytes) : remaining
      if (!size || size > max) rejectMedia(`Attachment is ${size} bytes; ${max} bytes available for this ${kind}.`)
      const file = isVideo ? readVideoPart({ mediaType, filename: item.filename, data: source.data }, remaining, limits.maxInlineVideoBytes) : undefined
      remaining -= size
      const slot = `[cursor-${kind}:${randomUUID()}]`
      const data = typeof source.data === "string" ? source.data : Buffer.from(source.data as Uint8Array).toString("base64")
      const filename = file?.filename ?? (typeof item.filename === "string" ? item.filename : "attachment")
      files.push({ slot, mediaType, filename, data })
      return { type: "text", text: slot }
    })
    messages[i] = { ...message, content }
  }
  if (!files.length) return
  event.messages = messages
  event.options = { ...event.options, [VIDEO_OPTION]: { model, files } }
}
