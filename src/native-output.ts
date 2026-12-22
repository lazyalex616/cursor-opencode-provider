import { realpathSync } from "node:fs"
import path from "node:path"
import { imageContentHash } from "./image-bytes.js"
import { isMp4, isPdf, type NativeAccess, type NativeSelection } from "./native-media.js"
import { asRecord, stringOrEmpty } from "./values.js"
import type { CursorSession } from "./session.js"
import type { BinaryWriteFacts } from "./write-dispatch.js"
import type { WriteDecision } from "./write-decision.js"

export const CURSOR_ARTIFACT_SAVE_TOOL = "cursor_artifact_save"
export const ARTIFACT_DESCRIPTION = "Internal Cursor document or generated video save. Only the provider supplies the single-use artifact id."

type RunMedia = NonNullable<CursorSession["nativeMedia"]>

export function nativeRunMedia(access: NativeAccess, selection: NativeSelection | undefined, command: unknown): RunMedia {
  return {
    pdf: access.pdf,
    pdfPages: access.pdfPages,
    generatedVideo: access.generatedVideo && command !== "image",
    documents: selection?.documents.map(file => ({ hash: imageContentHash(file.data), filename: file.filename })) ?? [],
    uploads: new Map(),
    videos: new Set(selection?.videos.map(file => imageContentHash(file.data))),
    claimedVideos: new Set(),
    savedCalls: new Set(),
    ...(command === "image" || command === "video"
      ? { command: { kind: command, started: false, confirmed: false, reported: false } } : {}),
  }
}

export function isArtifactSaver(name: string, description?: string): boolean {
  return name === CURSOR_ARTIFACT_SAVE_TOOL && description === ARTIFACT_DESCRIPTION
}

/** The generic Task executor cannot take the place of a native video reader. */
export function videoTask(request: unknown, display: unknown): boolean {
  const name = stringOrEmpty(asRecord(request)?.subagent_type)
  if (/^(watch[_-]?video|video[_-]?review|media[_-]?review)$/i.test(name)) return true
  const args = asRecord(asRecord(asRecord(display)?.task_tool_call)?.args)
  const kind = asRecord(args?.subagent_type)
  return kind?.watch_video != null || kind?.media_review != null
}

/** A local receipt and a remote result have separate meanings. An uploaded URL
 * or the body of a provider error must never appear in a notice. */
export function generationNotice(media: RunMedia, id: string, value: unknown): string | undefined {
  const call = asRecord(value)
  const video = asRecord(asRecord(call?.generate_video_tool_call)?.result)
  const image = asRecord(asRecord(call?.generate_image_tool_call)?.result)
  if (!video && !image) return
  const kind = video ? "video" : "image"
  const tool = video ? "GenerateVideo" : "GenerateImage"
  const requested = media.command?.kind === kind ? media.command : undefined
  let notice: string | undefined
  if (video?.error || image?.error) {
    const detail = stringOrEmpty(asRecord(video?.error ?? image?.error)?.error)
    const reason = /private inference/i.test(detail) ? "unavailable under private inference"
      : /access required|not available for this account|permission denied/i.test(detail) ? "access denied"
      : /rate limit|usage limit|plan limit/i.test(detail) ? "usage or rate limit"
      : "generation failed"
    notice = `Cursor ${tool}: ${reason}.`
  } else if (video?.uploaded) notice = "Cursor reported a remote video upload. No local save is implied."
  else if ((video?.success || (requested && image?.success)) && !media.savedCalls.has(kind + ":" + id)) {
    notice = `Cursor ${tool} reported success without a corresponding local save receipt.`
  }
  if (notice && requested && (!requested.callId || requested.callId === id)) requested.reported = true
  return notice
}

export function missingGenerationNotice(media: CursorSession["nativeMedia"]): string | undefined {
  const command = media?.command
  if (!command || command.confirmed || command.reported) return
  const tool = command.kind === "video" ? "GenerateVideo" : "GenerateImage"
  return command.started ? `Cursor ${tool} started, but no local save was confirmed.`
    : `No local ${tool} save or native start event was confirmed. This account or model may lack the tool.`
}

export function uploadKey(target: string): string {
  const key = path.resolve(target)
  return process.platform === "win32" ? key.toLowerCase() : key
}

/** An ordinary CLI document upload can leave a path in context even on a failed
 * write. Do not send an unrelated pre-existing file when that path is read. */
export function recordNativeReceipt(media: RunMedia, metadata: Record<string, unknown> | undefined, savedPath: string): void {
  let upload = media.uploads.get(uploadKey(savedPath))
  // The document saver returns a real path. The upload was registered
  // before the file existed and may use a cache alias such as /var.
  if (!upload && typeof metadata?.path === "string") {
    const original = media.uploads.get(uploadKey(metadata.path))
    if (original && original.hash === metadata.imageHash) {
      try {
        if (uploadKey(realpathSync(metadata.path)) === uploadKey(savedPath)) upload = original
      } catch { /* A missing or replaced path cannot confirm a save. */ }
    }
  }
  if (upload && upload.hash === metadata?.imageHash) upload.saved = true
  const kind = metadata?.generatedKind
  if (kind !== "image" && kind !== "video") return
  const id = kind === "video" ? metadata?.generateVideoCallId : metadata?.generateImageCallId
  if (typeof id !== "string" || !id) return
  media.savedCalls.add(kind + ":" + id)
  if (media.command?.kind === kind && (!media.command.callId || media.command.callId === id)) media.command.confirmed = true
}

export type ArtifactPlan = {
  kind: "save-artifact"
  decision: WriteDecision
  target: string
  hash: string
  mime: "application/pdf" | "video/mp4"
  inputCopy: false
  videoCallId?: string
  documentIndex?: number
}

/** Video writes in the shipped CLI have no WriteStepOf value or tool_call_id.
 * Require a unique, unconsumed generation matching the output name on this Run.
 * Never take content or a URL from the display message as a write request. */
function generationFor(
  session: Pick<CursorSession, "displayToolCalls" | "nativeMedia">,
  name: string,
  callId?: string,
): string | undefined {
  let match: string | undefined
  for (const [id, call] of session.displayToolCalls) {
    if (!id || (callId && id !== callId) || session.nativeMedia?.claimedVideos.has(id)) continue
    const video = asRecord(call.generate_video_tool_call)
    const args = asRecord(video?.args)
    if (video?.result || !args || !stringOrEmpty(args.prompt).trim()) continue
    const requested = stringOrEmpty(args.file_path).split(/[\\/]/).at(-1)?.replace(/\.mp4$/i, "")
    if (requested && !/^[.\s]*$/.test(requested)) {
      if (`${requested}.mp4` !== name) continue
    } else if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.mp4$/i.test(name)) continue
    if (match) return undefined
    match = id
  }
  return match
}

export function planNativeArtifact(input: {
  session: Pick<CursorSession, "openCodeSessionId" | "nativeMedia" | "displayToolCalls" | "sessionPermissionsUnavailable">
  facts: BinaryWriteFacts
  projectDir: string
  path: string
  data: Uint8Array
  callId?: string
  permitted: boolean
  blocked?: string
}): ArtifactPlan | { kind: "refuse"; decision: WriteDecision; reason: string; label: string; inputCopy: false } | undefined {
  const { facts, session, data, projectDir, callId } = input
  const media = session.nativeMedia
  if (!media || facts.decision.kind !== "unsupported-binary") return
  const document = isPdf(data)
  if (!document && !isMp4(data)) return
  const decision: WriteDecision = { kind: document ? "document-copy" : "generated-video", silentCandidate: false,
    reason: document ? "current-pdf-upload" : "native-video-output" }
  const refuse = (reason: string) => ({ kind: "refuse" as const, decision: facts.decision, label: "native artifact refused",
    reason: `${reason} No file was saved. Do not retry this write.`, inputCopy: false as const })
  if (!input.permitted || !session.openCodeSessionId || session.sessionPermissionsUnavailable || input.blocked) {
    return refuse(input.blocked || "The current host has not authorized a Cursor artifact save.")
  }
  const { target, step } = facts.evidence
  if (step !== "absent" && step !== "unspecified") return refuse("Unrelated write step.")
  const folder = path.resolve(projectDir, document ? "uploads" : "assets")
  const name = path.basename(input.path)
  if (!projectDir || !path.isAbsolute(input.path) || target.kind === "suspect" || target.kind === "relative" ||
    path.dirname(path.resolve(input.path)) !== folder || !name || /[<>:"|?*\x00-\x1f]/.test(name)) {
    return refuse("Unexpected native artifact target.")
  }
  const common = { kind: "save-artifact" as const, target: path.join(folder, name), decision, hash: facts.hash, inputCopy: false as const }
  if (document) {
    // The CLI's project-folder path uses sanitizeFilename + _<4 UUID digits>.
    const documentIndex = media.documents.findIndex(file => {
      if (file.hash !== facts.hash) return false
      const sanitized = file.filename.replace(/[^a-zA-Z0-9._-]/g, "_")
      return name === file.filename || name === sanitized || name.replace(/_[a-f0-9]{4}(?=\.pdf$)/i, "") === sanitized
    })
    if (callId || !media.pdf || documentIndex < 0 || !/\.pdf$/i.test(name) || media.uploads.has(uploadKey(common.target))) {
      return refuse("This PDF does not match an input of the current Run.")
    }
    return { ...common, mime: "application/pdf", documentIndex }
  }
  const videoCallId = media.generatedVideo && !media.videos.has(facts.hash) && generationFor(session, name, callId)
  if (!videoCallId) return refuse("No unique pending GenerateVideo call matches this MP4.")
  return { ...common, mime: "video/mp4", videoCallId }
}
