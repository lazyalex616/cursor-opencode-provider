import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { sniffImageMime } from "../image-bytes.js"
import { canForwardCursorImages } from "../model-metadata.js"
import { attachmentLimits, HOST_INLINE_BYTES, MAX_RUN_BYTES, USER_ATTACHMENTS } from "../attachment-limits.js"
import { isPdf, nativeAccess, rejectMedia, userBatchStart, type NativeMediaOptions } from "../native-media.js"
import { isGrokBuildProvider } from "../shared.js"
import { asRecord } from "../values.js"
import type { PluginContext, SessionContext, SessionPrompt, ToolDraft } from "./types.js"

// OpenCode 2.6.4 sends large desktop files as path references. Only an
// explicit user attachment is eligible, never a path parsed from prose, a
// file reference, a tool result, a URL supplied by a model or an old history item.
const types = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".webp", "image/webp"], [".gif", "image/gif"], [".pdf", "application/pdf"],
  [".mp4", "video/mp4"], [".webm", "video/webm"],
])

type Limits = ReturnType<typeof attachmentLimits>
type ResolveTarget = (id: string) => { wire: string; limits: Limits } | undefined
type Reader = Pick<PluginContext, "permission" | "location">
const supported = new Set(types.values())
type Source = { name: string; mime: string; size: number; before?: number } & (
  { path: string; stamp: string } | { base64: string }
)

export function localPath(value: string): boolean {
  return path.isAbsolute(value) && (process.platform !== "win32" || /^[A-Za-z]:[\\/]/.test(value))
    && !/^[\\/]{2}|[\x00-\x1f]/.test(value)
    && !value.slice(path.parse(value).root.length).includes(":")
}

function mimeOf(file: string) {
  const ext = path.extname(file).toLowerCase()
  if (/^\.(?:mp3|wav|aac|flac|ogg|oga|opus|m4a|aiff|wma|amr)$/.test(ext)) return "audio/unknown"
  if (/^\.(?:mov|mkv|avi|m4v|mpg|mpeg|wmv|flv|3gp|m3u8|ogv)$/.test(ext)) return "video/unknown"
  if (/^\.(?:avif|heif|heic|bmp|tif|tiff|ico|jxl)$/.test(ext)) return "image/unknown"
  return types.get(ext)
}

// Containers that `cursor_watch_video` converts. A playlist is never one of them.
const CONVERTIBLE = /^\.(?:mov|mkv|avi|m4v|mpg|mpeg|wmv|flv|3gp|ogv)$/

/** Only explicit media goes through this check. Other files belong to the host. */
export function mediaIssue(mime: string, wire: string, options: NativeMediaOptions): string | undefined {
  if (mime.startsWith("audio/")) return "Standalone audio input is unavailable on this Grok Build provider."
  if (mime.startsWith("image/")) {
    if (!supported.has(mime) && mime !== "image/*") return "Only PNG, JPEG, WebP and GIF images are supported."
    if (!canForwardCursorImages(wire)) return "Image input is unavailable on the selected Grok Build model."
  }
  const access = nativeAccess(options, wire)
  if (mime === "application/pdf" && !access.pdf) return "Native PDF input is unavailable on the selected Grok Build model."
  if (mime.startsWith("video/")) {
    if (!supported.has(mime)) return "Only inline MP4 and WebM are supported."
    if (!access.video) {
      const target = /^[a-z0-9._-]{1,100}$/i.test(wire) ? wire : "the selected model"
      return `The attached ${mime === "video/mp4" ? "MP4" : "WebM"} was not sent. ` +
        `Grok Build has no native inline video input enabled for ${target}. Remove the attachment or choose a video model.`
    }
  }
}

// Both the prompt and cursor_image_path must use the same order. Older
// descriptors have no position and were appended after all host media.
export function mergeAttachments<T>(host: T[], extra: { before: unknown; value: T }[], isMedia: (part: T) => boolean): T[] {
  const merged: T[] = []
  let offset = 0, next = 0
  for (const part of host) {
    if (isMedia(part)) {
      while (next < extra.length && extra[next].before === offset) merged.push(extra[next++].value)
      offset++
    }
    merged.push(part)
  }
  for (; next < extra.length; next++) merged.push(extra[next].value)
  return merged
}

function sizeIssue(size: number, mime: string, remaining: number, limits: Limits) {
  const max = mime.startsWith("video/") ? Math.min(limits.maxInlineVideoBytes, remaining) : remaining
  if (!Number.isSafeInteger(size) || size <= 0 || size > max) {
    return `Attachment is ${size} bytes; ${max} bytes available for ${mime}.`
  }
}

function relativeResource(directory: string, file: string) {
  const rel = path.relative(directory, file)
  return path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`) ? undefined : rel
}

function resource(file: string) {
  return process.platform === "win32" ? file.replaceAll("\\", "/") : file
}

export async function stamp(file: string, directory?: string) {
  const s = await lstat(file, { bigint: true })
  // Resolve the Location itself, but never follow an alias below it to
  // a different permission resource.
  const rel = directory === undefined ? undefined : relativeResource(directory, file)
  const expected = directory === undefined || rel === undefined ? path.resolve(file) : path.join(await realpath(directory), rel)
  if (!s.isFile() || path.relative(expected, await realpath(file)) !== "") {
    rejectMedia("Select a regular local file directly.")
  }
  return { size: Number(s.size), stamp: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` }
}

async function authorize(ctx: Reader, sessionID: string, agent: string | undefined, file: string) {
  if (!ctx.permission?.assert || !ctx.location || !localPath(file)) rejectMedia("Cannot authorize the selected attachment.")
  const directory = ctx.location.directory
  const rel = relativeResource(directory, file)
  const metadata = { filepath: file, source: "cursor-attachment" }
  if (rel === undefined) await ctx.permission.assert({ sessionID, agent, action: "external_directory",
    resources: [resource(path.join(path.dirname(file), "*"))], metadata })
  await ctx.permission.assert({ sessionID, agent, action: "read",
    resources: [resource(rel ?? file)], metadata })
  return directory
}

function intakeThreshold(mime: string, options: NativeMediaOptions) {
  // Even a short inline clip must survive a steer and the generic SDK adapter.
  if (mime.startsWith("video/")) return 0
  if (!mime.startsWith("image/")) return HOST_INLINE_BYTES
  return options.originalImages ? 0 : options.maxAttachmentBytes ? 288 * 1024 : HOST_INLINE_BYTES
}

export async function admitAttachments(ctx: PluginContext, event: SessionPrompt, options: NativeMediaOptions,
  resolve: ResolveTarget) {
  if (event.metadata) delete event.metadata[USER_ATTACHMENTS]
  const desktop = event.metadata?.attachments
  const files = event.prompt.files ?? []
  if (!files.length && !Array.isArray(desktop)) return
  const session = await ctx.session.get({ sessionID: event.sessionID })
  const selected = session.model
  if (!selected || !isGrokBuildProvider(selected.providerID) || session.id !== event.sessionID) return
  const target = resolve(selected.id)
  if (!target) return
  const { wire, limits } = target
  const sources: Source[] = []
  const keep: typeof files = []
  let remaining = limits.maxAttachmentBytes
  // OpenCode renders exceptions in a prompt hook as HTTP 500. Retain only
  // the reason, never rejected bytes, and report it in the model context
  // hook where the client displays a normal message error.
  let rejection: string | undefined
  const reserve = (size: number, mime: string) => {
    rejection ??= sizeIssue(size, mime, remaining, limits)
    if (rejection) return false
    remaining -= size
    return true
  }
  const capturedPaths = new Set<string>()
  // OpenCode 2.6.6 may re-encode a PNG over 384 KiB base64 even when the
  // decoded file is far below its 20 MiB input limit. Preserve explicit
  // large-image uploads, and let callers request byte parity for every size.
  const addPath = async (file: string, fromDesktop: boolean, before: number) => {
    const mime = mimeOf(file)
    if (!mime) return false
    if (!localPath(file)) {
      if (!fromDesktop) return false
      rejection ??= "Select a regular local file directly."
      return true
    }
    // Leave the path in the message: the model opens it with cursor_watch_video,
    // which checks permissions, converts the clip and attaches it to this conversation.
    if (ctx.permission?.assert && CONVERTIBLE.test(path.extname(file).toLowerCase()) && nativeAccess(options, wire).video) {
      const line = "Attached file: `" + file + "`"
      if (!event.prompt.text.split(/\r?\n/).includes(line)) event.prompt.text += (event.prompt.text ? "\n" : "") + line
      return true
    }
    rejection ??= mediaIssue(mime, wire, options)
    if (rejection) return true
    // The default prompt hook validates explicit references and handles
    // desktop video. Larger local-file reads require an explicit size policy.
    if (!fromDesktop && capturedPaths.has(file)) return true
    const originalVideo = fromDesktop && mime.startsWith("video/")
    if (!options.maxAttachmentBytes && !(options.originalImages && mime.startsWith("image/")) && !originalVideo) return false
    const directory = await authorize(ctx, event.sessionID, session.agent, file)
    const info = await stamp(file, directory).catch(() => undefined)
    if (!info) {
      rejection = "Cannot access the selected attachment. Select a regular local file directly."
      return true
    }
    if (info.size <= intakeThreshold(mime, options) && !originalVideo) return false
    if (reserve(info.size, mime)) {
      if (fromDesktop) capturedPaths.add(file)
      sources.push({ path: file, name: path.basename(file), mime, ...info, before })
    }
    return true
  }
  const choice = asRecord(event.metadata?.model)
  // Desktop 2.6.6 includes the model when creating a session, but omits
  // it on existing chats. Only the current session can supply that default.
  // Explicit mismatches must never grant permission to open a path.
  const sameModel = event.metadata?.model === undefined ||
    (choice?.providerID === selected.providerID && choice.modelID === selected.id)
  if (Array.isArray(desktop) && sameModel) {
    const lines = new Set(event.prompt.text.split(/\r?\n/))
    let before = 0
    for (const entry of desktop) {
      const ref = asRecord(entry)
      if (!ref || typeof ref.path !== "string" || ref.name !== path.basename(ref.path)
        || (ref.mentions !== undefined && (!Array.isArray(ref.mentions) || ref.mentions.length))
        || !lines.has(`Attached file: \`${ref.path}\``)) continue
      if (mimeOf(ref.path) && !await addPath(ref.path, true, before)) before++
    }
  }
  let before = 0
  for (const input of files) {
    // OpenCode 2.x packages/tui/src/prompt/attachment.ts uses [Image 1].
    // Desktop (packages/desktop/crates/opencode-kit/src/prompt.rs,
    // attachment_inputs_with_mentions) labels pasted bytes @filename.
    // Only the URI supplies bytes. Leave @ path references to the host.
    const inline = input.uri.startsWith("data:")
    const label = asRecord(input.mention)?.text
    if (!inline && input.mention && (typeof label !== "string" || label.startsWith("@"))) {
      keep.push(input)
      if (mimeOf(input.uri)) before++
      continue
    }
    if (input.uri.startsWith("file:")) {
      const url = URL.parse(input.uri)
      if (url && !url.host && !url.hash && !url.search) {
        let file: string
        try { file = fileURLToPath(url) } catch {
          if (!mimeOf(url.pathname)) {
            keep.push(input)
            continue
          }
          rejection ??= "Invalid local attachment URI."
          continue
        }
        if (await addPath(file, false, before)) continue
        if (mimeOf(file)) before++
      }
    }
    // Only an explicitly submitted data URL without a backing path needs
    // inline storage. Its single copy belongs to this user message. It is
    // never put in text, a config, a provider header or a global cache.
    if (inline) {
      const mime = /^data:([^;,]{1,48})[;,]/.exec(input.uri)?.[1]?.toLowerCase()
      if (mime) rejection ??= mediaIssue(mime, wire, options)
      if (rejection && mime && /^(?:image\/|audio\/|video\/|application\/pdf$)/.test(mime)) continue
      const prefix = /^data:([^;,]{1,48});base64,/.exec(input.uri)
      if (prefix && mime && supported.has(mime) && input.uri.length > intakeThreshold(mime, options) * 4 / 3) {
        const data = input.uri.slice(prefix[0].length)
        const size = Buffer.byteLength(data, "base64")
        if (size > intakeThreshold(mime, options)) {
          if (!reserve(size, mime)) continue
          if (Buffer.from(data, "base64").toString("base64") !== data) {
            rejection = "Invalid inline attachment encoding."
            continue
          }
          sources.push({ base64: data, size, mime, name: path.basename(input.name || "attachment"), before })
          continue
        }
      }
      if (mime && supported.has(mime)) before++
    }
    keep.push(input)
  }
  if (keep.length !== files.length) event.prompt.files = keep
  if (!sources.length && !rejection) return
  // A text-only steer into a running turn would lose the attachment.
  event.delivery = "queue"
  event.metadata = { ...event.metadata, [USER_ATTACHMENTS]: {
    session: event.sessionID, message: event.messageID, wire, ...(rejection ? { rejection } : { sources }),
  } }
}

export async function readUserAttachment(ctx: Reader, event: Pick<SessionContext, "sessionID" | "agent">,
  source: Record<string, unknown>) {
  const size = source.size
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > MAX_RUN_BYTES) {
    rejectMedia("Invalid attachment size.")
  }
  if (typeof source.base64 === "string") {
    if (source.path !== undefined || source.base64.length !== 4 * Math.ceil(size / 3)) rejectMedia("Invalid attachment length.")
    const bytes = Buffer.from(source.base64, "base64")
    if (bytes.length !== size || bytes.toString("base64") !== source.base64) rejectMedia("Invalid inline attachment encoding.")
    return bytes
  }
  const file = source.path
  if (typeof file !== "string" || !localPath(file) || !source.stamp) rejectMedia("Invalid attachment source.")
  const directory = await authorize(ctx, event.sessionID, event.agent, file)
  const changed = () => rejectMedia("The selected attachment changed. Attach it again.")
  if ((await stamp(file, directory).catch(changed)).stamp !== source.stamp) return changed()
  const h = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(changed)
  try {
    const s = await h.stat({ bigint: true })
    if (!s.isFile() || `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` !== source.stamp || Number(s.size) !== size) return changed()
    const buf = Buffer.alloc(size)
    for (let n = 0; n < size;) {
      const { bytesRead } = await h.read(buf, n, size - n, n)
      if (!bytesRead) return changed()
      n += bytesRead
    }
    if ((await stamp(file, directory).catch(changed)).stamp !== source.stamp) return changed()
    return buf
  } finally { await h.close() }
}

export async function includeAttachments(ctx: PluginContext, event: SessionContext, options: NativeMediaOptions | undefined,
  wire: string | undefined, limits: Limits | undefined) {
  const start = userBatchStart(event.messages)
  if (!event.messages.slice(start).some(m => m.role === "user" && m.metadata?.[USER_ATTACHMENTS])) return
  // Publish the batch only after every selected file has passed revalidation.
  const messages = event.messages.slice()
  let remaining = limits?.maxAttachmentBytes ?? 0
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]
    const input = asRecord(m.metadata?.[USER_ATTACHMENTS])
    if (m.role !== "user" || !input || input.session !== event.sessionID || input.message !== m.id) continue
    if (typeof input.rejection === "string") rejectMedia(input.rejection)
    if (!options || !wire || !limits) rejectMedia("Native attachment handling changed before delivery. Attach the files again.")
    if (input.wire !== wire || !Array.isArray(input.sources)) rejectMedia("The selected model changed before delivery.")
    const content = Array.isArray(m.content) ? m.content.slice() : [{ type: "text", text: m.content }]
    const extra = []
    for (const item of input.sources) {
      const source = asRecord(item)
      if (!source || typeof source.mime !== "string" || typeof source.size !== "number" || typeof source.name !== "string"
        || !supported.has(source.mime) || mediaIssue(source.mime, wire, options)) rejectMedia("Invalid attachment description.")
      const { size, mime, name } = source
      if (mime.startsWith("image/") && !options.originalImages &&
        (!options.maxAttachmentBytes || size <= intakeThreshold(mime, options))) {
        rejectMedia("Original image handling changed before delivery. Attach the files again.")
      }
      const issue = sizeIssue(size, mime, remaining, limits)
      if (issue) rejectMedia(issue)
      remaining -= size
      const bytes = await readUserAttachment(ctx, event, source)
      if (bytes.length !== size || (mime === "application/pdf" && !isPdf(bytes))
        || (mime.startsWith("image/") && sniffImageMime(bytes) !== mime)) rejectMedia("Attachment does not match its declared format.")
      extra.push({ before: source.before,
        value: { type: "media", filename: name, media: { mediaType: mime, source: { type: "bytes", data: bytes } } } })
    }
    // Keep Desktop's original message intact in history. Replace only the
    // generated path line for verified inline clips in the outgoing prompt.
    const markers = new Set<string>()
    for (const item of input.sources) {
      const source = asRecord(item)
      if (typeof source?.path === "string" && typeof source.mime === "string" && source.mime.startsWith("video/")) {
        markers.add("Attached file: `" + source.path + "`")
      }
    }
    const outgoing = markers.size ? content.map((part: { type: string; text?: string }) =>
      part?.type === "text" && typeof part.text === "string"
        ? { ...part, text: part.text.split(/(\r?\n)/).map((line: string) =>
          markers.has(line) ? "[Original video attached inline]" : line).join("") }
        : part) : content
    messages[i] = { ...m, content: mergeAttachments(outgoing, extra, part => part?.type === "media") }
  }
  event.messages = messages
}

// The built-in reader authorizes first and then enforces its 20 MiB ingest
// limit. Keep every other result, including denials and cancellations, intact.
// Only a matching document from this user turn may use the attachment reader.
export function registerAttachedPdfRead(draft: ToolDraft, ctx: PluginContext, options: NativeMediaOptions, resolve: ResolveTarget) {
  const context = ctx.session.context
  const dir = ctx.location?.directory
  if (!context || !dir || !options.pdfPages || attachmentLimits(options).maxAttachmentBytes <= HOST_INLINE_BYTES) return
  draft.update?.("read", tool => {
    const read = tool.execute
    tool.execute = async (args, run) => {
      try { return await read(args, run) } catch (error) {
        const cause = asRecord(asRecord(error)?.error)
        if (cause?._tag !== "ReadTool.MediaIngestLimitError" || cause.maximumBytes !== HOST_INLINE_BYTES
          || typeof args?.path !== "string" || mimeOf(args.path) !== "application/pdf" || run.signal.aborted) throw error
        const file = path.resolve(dir, args.path)
        if (!localPath(file)) throw error
        const { sessionID, messageID } = run
        const session = await ctx.session.get({ sessionID })
        if (!messageID || session.id !== sessionID || !session.model || !isGrokBuildProvider(session.model.providerID)
          || path.relative(dir, session.location.directory)) throw error
        const target = resolve(session.model.id)
        if (!target || !nativeAccess(options, target.wire).pdfPages) throw error
        const rows = (await context({ sessionID })).map(asRecord)
        const end = rows.findIndex(m => m?.type === "assistant" && m.id === messageID)
        if (end < 1) throw error
        const user = rows.slice(0, end).reverse().find(m => m?.type === "user" || m?.type === "idle")
        const input = asRecord(asRecord(user?.metadata)?.[USER_ATTACHMENTS])
        if (user?.type !== "user" || !input || input.session !== sessionID || input.message !== user.id
          || input.wire !== target.wire || input.rejection || !Array.isArray(input.sources)) throw error
        const source = input.sources.map(asRecord).find(s => s?.mime === "application/pdf" && typeof s.path === "string"
          && localPath(s.path) && path.relative(file, s.path) === "")
        if (!source || typeof source.size !== "number" || source.size <= HOST_INLINE_BYTES
          || source.size > target.limits.maxAttachmentBytes) throw error
        run.signal.throwIfAborted()
        const bytes = await readUserAttachment(ctx, run, source)
        run.signal.throwIfAborted()
        if (!isPdf(bytes)) throw error
        const mime = "application/pdf"
        return { output: { type: "media", uri: pathToFileURL(file).href, mime, name: path.basename(file) },
          content: [{ type: "text", text: `PDF read successfully: ${file} [${mime}]` },
            { type: "file", uri: `data:${mime};base64,${bytes.toString("base64")}`, mime, name: file }],
          metadata: { truncated: false } }
      }
    }
  })
}
