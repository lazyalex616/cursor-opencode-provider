/**
 * Hand-over between `cursor_watch_video` and the Run that called it, so a model
 * with native video input receives the clip in its own conversation. The
 * provider offers when it emits the call, the tool stages the clip, and the
 * provider attaches it while delivering the result.
 */
import { processShared } from "./process-shared.js"

export const WATCH_VIDEO_TOOL = "cursor_watch_video"
/** Opens the description of this package's tool, whatever its configured limit. */
export const WATCH_VIDEO_INTRO = "Watch a local video file, picture and sound, and answer a question about it. "

/** Do not treat a different host tool that happens to use the same name as ours. */
export function isWatchVideoTool(name: string, description?: string): boolean {
  return name === WATCH_VIDEO_TOOL && !!description?.startsWith(WATCH_VIDEO_INTRO)
}

/** Longest range that is attached; a longer one gets a separate Run. */
export const DEFAULT_VIDEO_INJECT_SECONDS = 180

/**
 * Cursor CLI treats a checkpoint blob graph above 100 MiB as too large to
 * transfer, and an attached clip stays in the graph twice, as raw bytes and as
 * base64 in the model message (about 2.33x). Attach only while the graph stays
 * under 80 MiB, leaving 20 MiB for the rest of the conversation.
 */
export const INJECTION_GRAPH_LIMIT_BYTES = 80 * 1024 * 1024
export const INJECTION_GRAPH_FACTOR = 2.4

export type VideoOffer = {
  /** The OpenCode session that issued the call, when available. */
  sessionID?: string
  /** Inline video limit of the calling model; the clip is prepared for it. */
  limit: number
  /** What this conversation can still take. */
  maxBytes: number
  maxSeconds: number
  fps?: number
}

export type StagedVideo = {
  data: Uint8Array
  mimeType: "video/mp4" | "video/webm"
  filename: string
  path: string
}

type Call = VideoOffer & { clip?: StagedVideo }

// Plain data only: the plugin and the model can be separate copies of this package.
const calls = processShared("video-injection.v1", () => new Map<string, Call>())
const MAX_CALLS = 8

export function offerVideoInjection(toolCallId: string, offer: VideoOffer): void {
  calls.delete(toolCallId)
  calls.set(toolCallId, { ...offer })
  while (calls.size > MAX_CALLS) calls.delete(calls.keys().next().value!)
}

export function videoOffer(toolCallId: string): VideoOffer | undefined {
  return calls.get(toolCallId)
}

export function stageVideo(toolCallId: string, clip: StagedVideo): boolean {
  const call = calls.get(toolCallId)
  if (!call || clip.data.length > call.maxBytes) return false
  call.clip = clip
  return true
}

export function takeStagedVideo(toolCallId: string, sessionID?: string): (StagedVideo & { fps?: number }) | undefined {
  const call = calls.get(toolCallId)
  if (call?.sessionID && call.sessionID !== sessionID) return undefined
  calls.delete(toolCallId)
  return call?.clip && { ...call.clip, ...(call.fps === undefined ? {} : { fps: call.fps }) }
}

/** Raw bytes one more clip may have in a conversation whose graph holds `graphBytes`. */
export function videoInjectionBudget(graphBytes: number): number {
  return Math.max(0, Math.floor((INJECTION_GRAPH_LIMIT_BYTES - graphBytes) / INJECTION_GRAPH_FACTOR))
}

const ATTACHED = " is attached to this conversation, right after this result.]"
const UNSEEN = "you cannot see it: do not describe it from memory. Call cursor_watch_video again if the current tool permits it."

/** Result text of a staged clip. `clip` names the file, size and range. */
export function videoAttachedText(clip: string, instructions: string): string {
  return `[${clip}${ATTACHED}\n${instructions}\n` +
    `If no video accompanies this result, or it was dropped by compaction or a change of model, ${UNSEEN}`
}

/**
 * Host history holds the result text but never the clip, so a conversation
 * rebuilt from it must not claim the attachment.
 */
export function videoResultInHistory(text: string): string {
  const end = text.indexOf("\n")
  const head = end === -1 ? text : text.slice(0, end)
  return head.startsWith('["') && head.endsWith(ATTACHED)
    ? `${head.slice(0, -ATTACHED.length)} was attached here earlier, but this conversation was rebuilt without it.]\n` +
      `Text already written about this video still stands, but ${UNSEEN}`
    : text
}

/** Said when a staged clip did not reach the model, so the result text is not taken as proof. */
export function videoNotAttachedNote(file: string, reason: string): string {
  return `The video ${JSON.stringify(file)} from cursor_watch_video did NOT reach this conversation (${reason}). ` +
    "You have not seen it: say so, and do not describe it. Retry only if cursor_watch_video permits it."
}
