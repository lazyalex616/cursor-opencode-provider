import { CURSOR_PROVIDER_ID } from "../shared.js"
import { USER_ATTACHMENTS } from "../attachment-limits.js"
import { isCursorImagePathTool, isCursorImageSaveTool } from "../image-save-tool.js"
import { isArtifactSaver } from "../native-output.js"
import { sessionRulesDenyEdits } from "../protocol/session-edits.js"
import { cursorModeRole } from "../protocol/cursor-mode.js"
import { getActiveCursorMode } from "../protocol/switch-mode.js"
import { asRecord } from "../values.js"
import { GENERATION_OPTION, MEDIA_REJECTION_PREFIX, nativeAccess, rejectMedia, userBatchStart, type NativeMediaOptions } from "../native-media.js"
import { requestsVideoPath, STRICT_VIDEO_PATH, strictVideoTool } from "../strict-video.js"
import { isWatchVideoTool, WATCH_VIDEO_TOOL } from "../video-injection.js"
import { hostTailNote } from "../prompt-history.js"
import { mediaIssue } from "./attachment-input.js"
import type { PluginContext, SessionContext } from "./types.js"

/** Like the CLI's /imagine skills, request an advertised provider tool. The
 * command submits exactly one normal user turn; it never calls a generator API. */
export async function registerMediaCommands(ctx: PluginContext, media: NativeMediaOptions) {
  const prompt = ctx.session.prompt
  if (!ctx.command || !prompt) return
  return ctx.command.transform(editor => {
    for (const kind of ["image", "video"] as const) {
      if (kind === "video" && !media.generatedVideo) continue
      const tool = kind === "video" ? "GenerateVideo" : "GenerateImage"
      editor.add({
        name: kind === "video" ? "cursor-imagine-video" : "cursor-imagine",
        description: `Request Grok Build's native ${tool} on the selected account. Generation may incur usage charges.`,
        async execute({ sessionID, prompt: input }) {
          const session = await ctx.session.get({ sessionID })
          const role = cursorModeRole(getActiveCursorMode(sessionID))
          if (session.model?.providerID !== CURSOR_PROVIDER_ID || sessionRulesDenyEdits(session.permissions)
            || session.agent === "plan" || session.agent === "ask" || role === "plan" || role === "read-only") {
            throw new Error("Select a writable Grok Build session to request native generation.")
          }
          if (!input.text.trim()) throw new Error("Supply a generation prompt.")
          await prompt({
            ...input, sessionID, delivery: "queue", metadata: { [GENERATION_OPTION]: kind },
            // Append instructions so existing attachment mention offsets stay valid.
            text: `${input.text}\n\nUse only the native Cursor ${tool} tool for this request. ` +
              `Use the direct tool if supplied. Otherwise, if advertised, use GetDynamicTools in namespace "cursor" ` +
              `and invoke the discovered ${tool} (or generate_${kind}) via CallDynamicTool with its exact schema. ` +
              `If unavailable or refused, report the reason and stop. Do not retry, switch models, run local code or use a substitute. ` +
              `Claim success only with a confirmed native ${tool} result and a matching save receipt. ` +
              `If either is missing, report what was confirmed and leave the output unverified. Report a local path only after the save is confirmed.`,
          })
        },
      })
    }
  })
}

// OpenCode omits idle markers and empty failed assistants when projecting a
// prompt. An earlier rejected video can otherwise block every later message,
// or be uploaded unintentionally after the user switches to a capable model.
// Drop only failed media requests with a proven boundary before a newer user,
// and only when this provider rejected the attachment locally (every such
// rejection carries MEDIA_REJECTION_PREFIX). Any other failure (network, rate
// limit, cancel) keeps the user's request in history.
// Older local rejections lack the marker. Match their specific messages, not
// generic phrases (a remote failure can also mention "native generation").
const LEGACY_MEDIA_REJECTIONS = [
  "Cursor attachment rejected:", "Cursor requires inline attachment bytes",
  "This Cursor model cannot receive native inline video.",
  "Native PDF input is unavailable on the selected Cursor model.",
  "The active agent cannot save this native output.",
  "The queued native generation requires Grok Build.",
  "Native generation requires an available Grok Build model and a writable agent.",
  "Native video generation is disabled.",
  "Request only one native generation per turn.",
]

function localMediaRejection(item: Record<string, unknown> | undefined): boolean {
  const error = asRecord(item?.error)
  return [item?.error, error?.message, asRecord(error?.data)?.message, item?.message]
    .some(value => typeof value === "string" &&
      (value.includes(MEDIA_REJECTION_PREFIX) || LEGACY_MEDIA_REJECTIONS.some(prefix => value.startsWith(prefix))))
}

// Context is rebuilt after each tool step. Use the same user boundary for
// both history cleanup and tool restrictions, even after a later tool ran.
function activeUserBatch(event: SessionContext) {
  let end = event.messages.length
  while (end > 0) {
    const last = event.messages[end - 1]
    if (last?.role === "user" && !hostTailNote(last)) break
    end--
  }
  const messages = event.messages.slice(0, end)
  const batch = messages.slice(userBatchStart(messages)).filter(m => m.role === "user" && !hostTailNote(m))
  return { end, batch }
}

export async function leaveFailedMediaInHistory(event: SessionContext, context: PluginContext["session"]["context"], strictNative = false) {
  if (!context || event.agent === "compaction") return
  const cursor = event.model.providerID === CURSOR_PROVIDER_ID
  const tail = activeUserBatch(event).batch.filter(m => typeof m.id === "string")
  if (tail.length < 2) return
  // A queued command can be refused after a provider switch. Its metadata
  // still belongs to us, but attachments on other providers never do.
  const candidates = new Set(tail.slice(0, -1).filter(m => {
    const kind = asRecord(m.metadata)?.[GENERATION_OPTION]
    if (kind === "image" || kind === "video") return true
    if (cursor && asRecord(m.metadata)?.[USER_ATTACHMENTS]) return true
    if (cursor && strictNative && requestsVideoPath(m)) return true
    return cursor && Array.isArray(m.content) && m.content.some((p: { type: string; media?: { mediaType?: string } }) =>
      p.type === "media" && /^(?:application\/pdf$|image\/|video\/|audio\/)/.test(p.media?.mediaType ?? ""))
  }).map(m => m.id))
  if (!candidates.size) return
  const records = await context({ sessionID: event.sessionID }).catch(() => undefined)
  if (!records) return
  const visible = new Set(tail.map(m => m.id))
  const failed = new Set<string>()
  let newerUser = false
  let beforeFailure = false
  for (let i = records.length - 1; i >= 0; i--) {
    const item = asRecord(records[i])
    if (item?.type === "idle") beforeFailure = newerUser && item.outcome === "failed" && localMediaRejection(item)
    if (item?.type !== "user" || typeof item.id !== "string" || !visible.has(item.id)) continue
    if (beforeFailure && candidates.has(item.id)) failed.add(item.id)
    newerUser = true
  }
  if (failed.size) event.messages = event.messages.filter(m => m.role !== "user" || !failed.has(m.id))
}

/** Follow the active user batch across tool steps and synthetic host reminders.
 * Only narrow the existing catalog. The provider still has to supply the native tool. */
export function scopeMediaRequest(event: SessionContext, options: NativeMediaOptions,
  wireId: string | undefined, commands: boolean, primary = true): void {
  const { end, batch } = activeUserBatch(event)
  if (!end) return
  const requests = commands ? batch.map(m => asRecord(m.metadata)?.[GENERATION_OPTION])
    .filter(kind => kind === "image" || kind === "video") : []
  const kind = requests[0]
  if (event.model.providerID !== CURSOR_PROVIDER_ID) {
    if (kind) rejectMedia("The queued native generation requires Grok Build.")
    return
  }
  if (requests.length > 1) rejectMedia("Request only one native generation per turn.")
  const attachments = batch.flatMap(m => Array.isArray(m.content) ? m.content : [])
    .filter(p => p?.type === "media").map(p => p.media?.mediaType)
  const pdf = attachments.includes("application/pdf")
  const video = attachments.some(mime => typeof mime === "string" && mime.startsWith("video/"))
  const access = nativeAccess(options, wireId ?? "")
  if (kind && (!wireId || event.agent === "plan" || event.agent === "ask")) {
    rejectMedia("Native generation requires an available Grok Build model and a writable agent.")
  }
  // Validate before the generic SDK can discard unsupported attachments, even
  // in normal coding sessions. A tool continuation has no new files to send.
  if (userBatchStart(event.messages) < end) {
    for (const mime of attachments) {
      if (typeof mime !== "string") continue
      const issue = mediaIssue(mime, wireId ?? "", options)
      if (issue) rejectMedia(issue)
    }
  }
  if (primary && !kind && options.strictNative && (video || batch.some(requestsVideoPath))) {
    if (!access.video) rejectMedia("Strict native video: this model has no enabled video input. " +
      "No video was sent. Select a model with video input to analyze the original file.")
    if (!video) {
      if (userBatchStart(event.messages) < end &&
        !isWatchVideoTool(WATCH_VIDEO_TOOL, event.tools?.[WATCH_VIDEO_TOOL]?.description)) {
        rejectMedia("Strict native video: the authorized video reader is unavailable. Attach the original MP4 or WebM directly.")
      }
      event.options = { ...event.options, [STRICT_VIDEO_PATH]: true }
    }
    event.tools = Object.fromEntries(Object.entries(event.tools ?? {}).filter(([name, tool]) =>
      strictVideoTool(video ? "attachment" : "path", name, tool.description)))
  }
  if (!kind && !(options.restrictAttachmentTools && (pdf || video))) return
  if (kind === "video" && !access.generatedVideo) rejectMedia("Native video generation is disabled.")
  const selected = Object.entries(event.tools).filter(([name, t]) => name === "read" ||
    (kind && options.imagePaths && isCursorImagePathTool(name, t.description)) ||
    (kind === "image" && isCursorImageSaveTool(name, t.description)) ||
    ((kind === "video" || pdf) && isArtifactSaver(name, t.description)))
  const tools = Object.fromEntries(selected)
  if (kind) {
    const saver = kind === "image" ? isCursorImageSaveTool : isArtifactSaver
    if (!selected.some(([name, t]) => saver(name, t.description))) {
      rejectMedia("The active agent cannot save this native output.")
    }
    event.options = { ...event.options, [GENERATION_OPTION]: kind }
  }
  event.tools = tools
}
