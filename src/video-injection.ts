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

export function takeStagedVideo(toolCallId: string): (StagedVideo & { fps?: number }) | undefined {
  const call = calls.get(toolCallId)
  calls.delete(toolCallId)
  return call?.clip && { ...call.clip, ...(call.fps === undefined ? {} : { fps: call.fps }) }
}

/** Raw bytes one more clip may have in a conversation whose graph holds `graphBytes`. */
export function videoInjectionBudget(graphBytes: number): number {
  return Math.max(0, Math.floor((INJECTION_GRAPH_LIMIT_BYTES - graphBytes) / INJECTION_GRAPH_FACTOR))
}

/** Said when a staged clip did not reach the model, so the result text is not taken as proof. */
export function videoNotAttachedNote(file: string, reason: string): string {
  return `The video ${JSON.stringify(file)} from cursor_watch_video did NOT reach this conversation (${reason}). ` +
    "You have not seen it: say so, and do not describe it. To watch it, call cursor_watch_video again with " +
    "model set (for example gemini-4-neon), which uses a separate request."
}
