// These are different units of admission: OpenCode's built-in inline file,
// the decoded AgentClientMessage (including context), and one inline video.
export const HOST_INLINE_BYTES = 20 * 1024 * 1024
export const MAX_RUN_BYTES = 50_000_000
export const MAX_INLINE_VIDEO_BYTES = 15 * 1024 * 1024
export const ATTACHMENT_OPTION = "cursorAttachmentLimits"
export const USER_ATTACHMENTS = "cursorUserAttachments"

// A Connect reader may advertise a lower decoded-message limit than the
// catalog. Remember only bounded, short-lived observations for that login
// and origin. The scope is an opaque digest, never a credential or URL.
const observedRequests = new Map<string, { bytes: number; until: number }>()
export function requestBudget(scope: string, configured: number, now = Date.now()): number {
  const entry = observedRequests.get(scope)
  if (!entry || entry.until <= now) {
    if (entry) observedRequests.delete(scope)
    return configured
  }
  return Math.min(configured, entry.bytes)
}

export function observeRequestLimit(scope: string, sent: number, bytes: number, now = Date.now()): void {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes >= sent || bytes >= MAX_RUN_BYTES) return
  const cap = requestBudget(scope, bytes, now)
  observedRequests.delete(scope)
  if (observedRequests.size >= 32) observedRequests.delete(observedRequests.keys().next().value!)
  observedRequests.set(scope, { bytes: cap, until: now + 10 * 60_000 })
}

const fields = [
  ["maxAttachmentBytes", "max_attachment_bytes"],
  ["maxInlineVideoBytes", "max_inline_video_bytes"],
  ["maxRequestBytes", "max_request_bytes"],
] as const
export type AttachmentCaps = Partial<Record<typeof fields[number][0], number>>

// AvailableModels currently omits byte limits. Only explicit byte fields
// count, including decimal int64 strings in protobuf JSON. Never infer a
// size from a context window, image support flag, or file count.
export function attachmentCaps(value: unknown): AttachmentCaps {
  const caps: AttachmentCaps = {}
  if (!value || typeof value !== "object" || Array.isArray(value)) return caps
  for (const pair of fields) {
    const key = pair[0]
    for (const field of pair) {
      if (!Object.hasOwn(value, field)) continue
      const raw = (value as Record<string, unknown>)[field]
      const n = typeof raw === "string" && /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : raw
      if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) caps[key] = Math.min(caps[key] ?? n, n)
    }
  }
  return caps
}

// A cached catalog and a live provider can briefly be different generations.
// The stricter value wins until both have refreshed. Nothing raises a cap.
export function attachmentLimits(options?: AttachmentCaps, model?: AttachmentCaps, published?: unknown) {
  const local = attachmentCaps(options)
  const upstream = attachmentCaps(model)
  const listed = attachmentCaps(published)
  const cap = (key: keyof AttachmentCaps, fallback: number) =>
    Math.min(fallback, local[key] ?? Infinity, upstream[key] ?? Infinity, listed[key] ?? Infinity)
  const maxRequestBytes = cap("maxRequestBytes", MAX_RUN_BYTES)
  const maxAttachmentBytes = cap("maxAttachmentBytes", Math.min(maxRequestBytes, local.maxAttachmentBytes ?? HOST_INLINE_BYTES))
  const maxInlineVideoBytes = cap("maxInlineVideoBytes", Math.min(maxAttachmentBytes, MAX_INLINE_VIDEO_BYTES))
  return { maxRequestBytes, maxAttachmentBytes, maxInlineVideoBytes }
}
