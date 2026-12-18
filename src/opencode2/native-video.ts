import { randomUUID } from "node:crypto"
import { MAX_INLINE_VIDEO_BYTES, MAX_INLINE_VIDEOS, readVideoPart, rejectMedia, userBatchStart, VIDEO_OPTION } from "../native-media.js"
import { CURSOR_PROVIDER_ID } from "../shared.js"
import { hostTailNote } from "../prompt-history.js"
import { asRecord } from "../values.js"
import type { SessionContext } from "./types.js"

/**
 * OpenCode 2.6.3 filters inline video from the generic ai-sdk file parts before
 * dispatch. Its provider-specific request options carry Cursor's original video
 * bytes in this call only. The Run encoder checks the selected wire model again.
 * Never put file data in text, config, request headers or a process-wide store.
 */
export function selectTurnVideos(event: SessionContext, model: string): void {
  if (event.model.providerID !== CURSOR_PROVIDER_ID) return
  const files: { slot: string; mediaType: string; filename: string; data: string }[] = []
  let remaining = MAX_INLINE_VIDEO_BYTES
  const start = userBatchStart(event.messages)
  const messages = event.messages.slice()
  for (let i = start; i < messages.length; i++) {
    const message = messages[i]
    if (message?.role !== "user" || !Array.isArray(message.content) || hostTailNote(message)) continue
    const content = message.content.map((part: unknown) => {
      const item = asRecord(part)
      if (item?.type !== "media") return part
      const asset = asRecord(item.media)
      const mediaType = asset?.mediaType
      if (typeof mediaType !== "string" || !mediaType.startsWith("video/")) return part
      const source = asRecord(asset?.source)
      if (source?.type !== "bytes" && source?.type !== "base64") rejectMedia("Grok Build video needs inline file data")
      if (files.length >= MAX_INLINE_VIDEOS) rejectMedia("Too many inline videos in one Grok Build turn")
      const file = readVideoPart({ mediaType, filename: item.filename, data: source.data }, remaining)
      remaining -= file.data.length
      const slot = `[cursor-video:${randomUUID()}]`
      files.push({ slot, mediaType, filename: file.filename, data: Buffer.from(file.data).toString("base64") })
      return { type: "text", text: slot }
    })
    messages[i] = { ...message, content }
  }
  if (!files.length) return
  event.messages = messages
  event.options = { ...event.options, [VIDEO_OPTION]: { model, files } }
}
