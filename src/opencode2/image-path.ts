import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { opencodeProjectDir } from "../context/paths.js"
import { imageContentHash, sniffImageMime } from "../image-bytes.js"
import { MAX_CURSOR_IMAGE_INPUT_BYTES } from "../image-input.js"
import { executeCursorImageSave, type ImageSaveResult, type ImageSaveToolContext } from "../image-save.js"
import { discardPendingCursorImage, stageCursorImage, takeCursorImageSaveReceipt } from "../image-staging.js"
import { cursorModeRole } from "../protocol/cursor-mode.js"
import { sessionRulesDenyEdits } from "../protocol/session-edits.js"
import { getActiveCursorMode } from "../protocol/switch-mode.js"
import { CURSOR_PROVIDER_ID } from "../shared.js"
import { asRecord } from "../values.js"
import type { PluginContext, ToolExecutionContext } from "./types.js"

// Read only files that the user put in the current session. Tool results,
// assistant images, paths mentioned in prose and later inbox turns are ineligible.
function attachment(messages: readonly unknown[], messageID: string, index: number) {
  const boundary = messages.findIndex(m => asRecord(m)?.id === messageID && asRecord(m)?.type === "assistant")
  if (!messageID || boundary < 0) return
  for (let i = boundary - 1; i >= 0; i--) {
    const message = asRecord(messages[i])
    if (message?.type !== "user" || !Array.isArray(message.files)) continue
    const images = message.files.map(asRecord).filter(f => typeof f?.mime === "string" && f.mime.startsWith("image/"))
    if (images.length) return images[index - 1]
  }
}

function localSource(value: unknown): string | undefined {
  const source = asRecord(value)
  if (source?.type !== "uri" || typeof source.uri !== "string") return
  try {
    const url = new URL(source.uri)
    if (url.protocol !== "file:" || url.hostname || url.search || url.hash) return
    const filename = fileURLToPath(url)
    if (path.isAbsolute(filename) && !/^[\\/]{2}/.test(filename) && !filename.includes("\0")) return filename
  } catch { /* An opaque source can only supply its original inline attachment. */ }
}

/** A source URI is a hint. Authorize the local file and match its bytes before
 * returning it. A changed source cannot silently replace the submitted image. */
async function matchingSource(file: string, bytes: Buffer, ctx: ImageSaveToolContext): Promise<boolean> {
  if (!ctx.ask) throw new Error("Image source permissions unavailable")
  const rel = path.relative(ctx.directory, file)
  const external = path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)
  const metadata = { filepath: file, source: "cursor-image-path" }
  if (external) {
    const glob = path.join(path.dirname(file), "*").replaceAll("\\", "/")
    await ctx.ask({ permission: "external_directory", patterns: [glob], always: [glob], metadata })
    ctx.signal?.throwIfAborted()
  }
  const resource = (external ? file : rel).replaceAll("\\", "/")
  await ctx.ask({ permission: "read", patterns: [resource], always: [resource], metadata })
  ctx.signal?.throwIfAborted()
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size !== bytes.length || await realpath(file) !== path.resolve(file)) return false
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) return false
      const current = Buffer.alloc(bytes.length + 1)
      let pos = 0
      while (pos < current.length) {
        ctx.signal?.throwIfAborted()
        const { bytesRead } = await handle.read(current, pos, current.length - pos, pos)
        if (bytesRead === 0) break
        pos += bytesRead
      }
      const after = await lstat(file)
      return pos === bytes.length && bytes.equals(current.subarray(0, pos)) && after.isFile() && after.size === stat.size
        && after.dev === stat.dev && after.ino === stat.ino && await realpath(file) === path.resolve(file)
    } finally { await handle.close() }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false
    throw e
  }
}

export async function executeImagePath(input: unknown, host: Pick<PluginContext, "session">,
  context: ToolExecutionContext, save: ImageSaveToolContext): Promise<ImageSaveResult> {
  const args = asRecord(input)
  const index = args?.index
  if (!args || Object.keys(args).some(k => k !== "index") || typeof index !== "number" || !Number.isSafeInteger(index) || index < 1) {
    throw new Error("Supply only a one-based image index")
  }
  const { sessionID, signal } = context
  signal.throwIfAborted()
  if (!sessionID || sessionID !== save.sessionID || !save.ask || !host.session.context) throw new Error("Missing image owner")
  const info = await host.session.get({ sessionID })
  const role = cursorModeRole(getActiveCursorMode(sessionID))
  if (info.id !== sessionID || info.model?.providerID !== CURSOR_PROVIDER_ID || role === "plan" || role === "read-only"
    || [context.agent, info.agent].some(a => a === "plan" || a === "ask") || sessionRulesDenyEdits(info.permissions)
    || path.resolve(info.location.directory) !== path.resolve(save.directory)) throw new Error("A writable Cursor session is required")
  const file = attachment(await host.session.context({ sessionID }), context.messageID, index)
  signal.throwIfAborted()
  if (!file || typeof file.data !== "string" || file.data.length > Math.ceil(MAX_CURSOR_IMAGE_INPUT_BYTES / 3) * 4) {
    throw new Error("No eligible image at that index in the latest user image batch")
  }
  const bytes = Buffer.from(file.data, "base64")
  const mime = sniffImageMime(bytes)
  if (!mime || mime !== file.mime || bytes.length > MAX_CURSOR_IMAGE_INPUT_BYTES || bytes.toString("base64") !== file.data) {
    throw new Error("Invalid or unsupported attachment image")
  }
  const source = localSource(file.source)
  if (source && await matchingSource(source, bytes, save)) {
    signal.throwIfAborted()
    return { title: source, output: `Existing image: ${source} (${bytes.length} bytes).`, bytes: bytes.length }
  }
  signal.throwIfAborted()
  const projectDir = opencodeProjectDir(path.resolve(save.directory))
  const suffix = mime === "image/jpeg" ? "jpg" : mime.substring(6)
  const target = path.join(projectDir, "assets", `input-${imageContentHash(bytes).slice(0, 20)}.${suffix}`)
  const id = stageCursorImage({ sessionId: sessionID, inputPath: true, path: target, projectDir, mime, data: bytes })
  try {
    const saved = await executeCursorImageSave({ image_id: id }, save)
    const receipt = takeCursorImageSaveReceipt(id, sessionID)
    if (!receipt || receipt.bytes !== bytes.length) throw new Error("The image path could not be confirmed")
    return { ...saved, title: receipt.path }
  } finally {
    discardPendingCursorImage(id)
  }
}
