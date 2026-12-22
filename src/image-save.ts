/**
 * Commit a staged Cursor image to disk, gated by OpenCode's own permission.
 *
 * Host-neutral on purpose: this module imports no host plugin package.
 */

import { imageContentHash } from "./image-bytes.js"
import fs from "node:fs"
import path from "node:path"
import { errorMessage, trace } from "./debug.js"
import {
  MAX_DISTINCT_IMAGE_NAMES,
  distinctImageName,
  finishCursorImageSave,
  peekPendingCursorImage,
  recordCursorImageSaveReceipt,
  reservedByOtherImage,
  sameBytes,
  takePendingCursorImage,
  type PendingCursorImage,
} from "./image-staging.js"

/**
 * Marks a refusal that must reach Cursor as `WriteResult.permission_denied`
 * rather than a generic error — the variant its own executor returns and its
 * agent branches on. Both sides of this string are ours, so matching on it is
 * a contract, not a guess at someone else's message.
 */
export const IMAGE_PERMISSION_DENIED_PREFIX = "CursorImagePermissionDenied:"

/** The subset of OpenCode's plugin ToolContext this needs. */
export type ImageSaveToolContext = {
  worktree: string
  directory: string
  signal?: AbortSignal
  /** Host session running the tool; an image staged for another session is not this caller's to save. */
  sessionID?: string
  /**
   * Classic OpenCode supplies ToolContext.ask; OpenCode 2 adapts the public
   * plugin permission.assert API. Native entrypoints require that callback.
   * Explicit null preserves the public API for callers that own authorization;
   * an omitted callback is refused, never treated as permission.
   */
  ask: ((input: {
    permission: string
    patterns: string[]
    always: string[]
    metadata: Record<string, unknown>
  }) => Promise<void>) | null
}

export type ImageSaveResult = {
  title: string
  output: string
  bytes: number
  attachments?: Array<{ type: "file"; mime: string; url: string; filename?: string }>
}

/**
 * Prove the staged target still resolves inside one of the roots it was mapped
 * into. `remapCursorImageWritePath` already chose the location; this re-checks
 * it against the *real* paths, because a symlink planted between mapping and
 * commit could otherwise redirect the write. Mirrors the containment rule the
 * correlated-edit read applies before answering with complete file content.
 */
export function resolveContainedImagePath(
  target: string,
  allowedRoots: readonly string[],
): { path: string; relative: string; root: string } | { error: string } {
  const roots = allowedRoots.filter(Boolean).map((root) => path.resolve(root))
  if (roots.length === 0) return { error: "no writable root is configured" }
  const absolute = path.isAbsolute(target) ? path.resolve(target) : path.resolve(roots[0]!, target)

  // The file need not exist yet; its closest existing ancestor must still
  // resolve inside an allowed root. A dangling symlink at `probe` makes
  // `realpathSync` throw ENOENT even though the link itself exists on disk.
  const realTarget = resolveProspectivePath(absolute)
  if (!realTarget) return { error: "target path could not be resolved" }
  for (const root of roots) {
    const realRoot = resolveProspectivePath(root)
    if (!realRoot) continue
    const relative = path.relative(realRoot, realTarget)
    if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      // Report the root as the caller supplied it (resolved but not realpathed)
      // so callers can compare it against their own roots — on macOS a temp dir
      // realpaths from /var to /private/var and would never match otherwise.
      return { path: realTarget, relative, root }
    }
  }
  return { error: "target path resolves outside the workspace and project folder" }
}

/**
 * Resolve a root the same way the target was resolved. Comparing a realpath
 * target against a lexical root misreads a symlinked project root (macOS
 * /var → /private/var, or a worktree reached through a link) as external.
 */
function resolveProspectivePath(absolute: string): string | undefined {
  // POSIX reports ENOTDIR below an existing file. Resolve that file
  // first, then let mkdir report the blocked component after permission.
  const missing = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR"
  }
  let probe = absolute
  for (;;) {
    try {
      return path.join(fs.realpathSync(probe), path.relative(probe, absolute))
    } catch (error) {
      if (!missing(error)) return
      try {
        fs.lstatSync(probe)
        return // Dangling link, not a missing directory.
      } catch (statError) {
        if (!missing(statError)) return
      }
      const parent = path.dirname(probe)
      if (parent === probe) return
      probe = parent
    }
  }
}

function realRoot(root: string): string {
  return resolveProspectivePath(path.resolve(root)) ?? path.resolve(root)
}

/**
 * Mirror of OpenCode's `containsPath`: a target inside the session directory or
 * worktree is internal. A worktree of `/` is skipped there because it would
 * match every absolute path and silently disable the external gate.
 */
function isInsideProject(target: string, worktree: string, directory: string): boolean {
  for (const root of [directory, worktree]) {
    if (!root || root === "/") continue
    const relative = path.relative(realRoot(root), target)
    if (relative === "") return true
    if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return true
  }
  return false
}

/**
 * Execute the commit. `image_id` is the only input: the path and bytes come
 * from this process's staging table, so a caller without a real handle — the
 * model of any provider, replaying a used id, or guessing — writes nothing.
 */
export async function executeCursorImageSave(
  args: { image_id?: unknown },
  ctx: ImageSaveToolContext,
): Promise<ImageSaveResult> {
  const imageId = typeof args.image_id === "string" ? args.image_id : ""
  if (!imageId) throw new Error("No image id was provided, so there is nothing to save.")
  return commitStaged(imageId, ctx, false)
}

export async function executeCursorArtifactSave(
  args: { artifact_id?: unknown }, ctx: ImageSaveToolContext,
): Promise<ImageSaveResult> {
  if (!ctx.sessionID || typeof ctx.ask !== "function" || typeof args.artifact_id !== "string") {
    throw new Error(`${IMAGE_PERMISSION_DENIED_PREFIX} A native artifact needs a host session and permission check.`)
  }
  return commitStaged(args.artifact_id, ctx, true)
}

async function commitStaged(imageId: string, ctx: ImageSaveToolContext, artifact: boolean): Promise<ImageSaveResult> {
  // Expired, already committed, never existed, or staged for another session.
  // Identical response for all: nothing here should confirm whether an id was
  // ever valid, and a caller of the wrong session must not burn the handle.
  const missing = () => new Error(`No pending Cursor ${artifact ? "artifact" : "image"} matches that id. It may have already been saved or expired.`)
  const staged = peekPendingCursorImage(imageId)
  if (Boolean(staged?.artifact) !== artifact) throw missing()
  if (staged?.sessionId && staged.sessionId !== ctx.sessionID) throw missing()
  const image = takePendingCursorImage(imageId)
  if (!image) throw missing()
  // The path stays reserved through the permission wait, so another image
  // staged meanwhile under the same name is kept beside it.
  try {
    return await commitCursorImage(image, ctx)
  } finally {
    finishCursorImageSave(image.id)
  }
}

/**
 * Remove the file a failed save created, and only that file: another writer
 * may have put its own file at the name since, which is left alone.
 */
function removeIfCreated(target: string, created: fs.BigIntStats | undefined): void {
  if (!created) return
  try {
    const current = fs.lstatSync(target, { bigint: true })
    if (current.isFile() && current.dev === created.dev && current.ino === created.ino) fs.unlinkSync(target)
  } catch { /* the save's own failure is what gets reported */ }
}

/** `target` already holds exactly `data` as a regular file (never through a link). */
function holdsBytes(target: string, data: Uint8Array): boolean {
  try {
    const stat = fs.lstatSync(target)
    return stat.isFile() && stat.size === data.length && sameBytes(fs.readFileSync(target), data)
  } catch {
    return false
  }
}

/**
 * Save under the first name nothing else holds. Each candidate is checked for
 * containment and permission as the actual path, then created exclusively
 * (O_CREAT|O_EXCL), so a file that appeared meanwhile, from another process or
 * during the permission wait, is never overwritten: the next name is checked
 * and authorized again. A name already holding these exact bytes is the saved
 * file (a resent write). A failed write removes the file it created, never a
 * file another writer put at the name.
 */
async function commitCursorImage(image: PendingCursorImage, ctx: ImageSaveToolContext): Promise<ImageSaveResult> {
  assertStillRequested(image, ctx)
  const workspace = ctx.worktree || ctx.directory
  const allowedRoots = [image.projectDir, workspace].filter((root): root is string => !!root)
  // Staging retains a mutable view, so the dispatch digest is not proof of these bytes.
  const hash = imageContentHash(image.data)
  // Cursor's upload path is fixed before the write. A renamed document would
  // direct its next read to someone else's file. A generated asset can be renamed.
  const attempts = image.artifact === "document" ? 0 : MAX_DISTINCT_IMAGE_NAMES
  for (let attempt = 0; attempt <= attempts; attempt++) {
    const candidate = distinctImageName(image.path, hash, attempt)
    if (reservedByOtherImage(candidate, image.data, image.id)) continue
    const saved = await saveAtCandidate(image, ctx, candidate, allowedRoots, workspace)
    if (saved === "taken") continue
    recordCursorImageSaveReceipt({
      id: image.id,
      path: saved.path,
      bytes: image.data.length,
      ...(image.sessionId ? { sessionId: image.sessionId } : {}),
      savedAt: Date.now(),
    })
    return saved.result
  }
  throw new Error(`No free name for the ${image.artifact ?? "image"} beside ${image.path}; nothing was overwritten.`)
}

function assertStillRequested(image: PendingCursorImage, ctx: ImageSaveToolContext) {
  ctx.signal?.throwIfAborted()
  if (image.artifact && image.receiptReleased) throw new Error("Cursor withdrew this artifact write.")
}

async function saveAtCandidate(
  image: PendingCursorImage,
  ctx: ImageSaveToolContext,
  candidate: string,
  allowedRoots: string[],
  workspace: string,
): Promise<{ path: string; result: ImageSaveResult } | "taken"> {
  // A link at the name is never written or reported through, whatever it points at.
  try {
    if (fs.lstatSync(candidate).isSymbolicLink()) return "taken"
  } catch { /* nothing there yet */ }
  const contained = resolveContainedImagePath(candidate, allowedRoots)
  if ("error" in contained) {
    trace(`image save: refused path=${JSON.stringify(candidate)} reason=${contained.error}`)
    throw new Error(`Refusing to save the ${image.artifact ?? "generated image"}: ${contained.error}.`)
  }
  if ((image.artifact || image.inputPath) && (!image.projectDir || contained.path !== path.join(realRoot(image.projectDir),
    image.artifact === "document" ? "uploads" : "assets", path.basename(candidate)))) {
    throw new Error(`${IMAGE_PERMISSION_DENIED_PREFIX} Unexpected resolved artifact path.`)
  }

  // Mirror what OpenCode's own `write` tool does, in the same order: an
  // external-directory gate for targets outside the project, then the `edit`
  // permission. Cursor writes generated images into the project folder, which
  // is under the host cache and therefore *outside* the worktree — exactly the
  // case `assertExternalDirectory` exists for. Asking only for `edit` would
  // quietly skip a boundary the host enforces for every one of its own writes.
  const editPattern = path.relative(realRoot(workspace), contained.path)
  if (typeof ctx.ask === "function") {
    try {
      if (!isInsideProject(contained.path, workspace, ctx.directory)) {
        const parentDir = path.dirname(contained.path)
        const glob = path.join(parentDir, "*").replaceAll("\\", "/")
        await ctx.ask({
          permission: "external_directory",
          patterns: [glob],
          always: [glob],
          metadata: { filepath: contained.path, parentDir },
        })
        assertStillRequested(image, ctx)
      }
      await ctx.ask({
        permission: "edit",
        patterns: [editPattern],
        always: ["*"],
        metadata: {
          filepath: contained.path,
          mime: image.mime,
          bytes: image.data.length,
          source: image.inputPath ? "cursor-image-path" : image.artifact === "document" ? "cursor-upload-pdf"
            : image.artifact === "video" ? "cursor-generate-video" : "cursor-generate-image",
        },
      })
    } catch (error) {
      assertStillRequested(image, ctx)
      const reason = errorMessage(error)
      trace(`image save: permission refused path=${JSON.stringify(contained.path)} reason=${reason}`)
      throw new Error(`${IMAGE_PERMISSION_DENIED_PREFIX} ${reason}`)
    }
  } else if (ctx.ask === null) {
    trace(
      `image save: host cannot prompt; writing after containment ` +
        `path=${JSON.stringify(contained.path)}`,
    )
  } else {
    const reason = "this host did not provide a permission prompt for the write"
    trace(`image save: permission refused path=${JSON.stringify(contained.path)} reason=${reason}`)
    throw new Error(`${IMAGE_PERMISSION_DENIED_PREFIX} ${reason}`)
  }

  // Cursor correlates ordinary image copies by the selected name. A
  // symlinked cache root must not look like a collision or a renamed file.
  // Keep the physical receipt for documents and generated video.
  const reported = !image.artifact && path.resolve(candidate) === path.join(contained.root, contained.relative)
    ? path.resolve(candidate) : contained.path
  // Permission may wait on the user. Re-resolve afterward so a directory
  // replaced during that wait cannot redirect the authorized write.
  assertStillRequested(image, ctx)
  const current = resolveContainedImagePath(candidate, allowedRoots)
  if ("error" in current || current.path !== contained.path) {
    throw new Error(`${IMAGE_PERMISSION_DENIED_PREFIX} The ${image.artifact ?? "image"} target changed while permission was pending.`)
  }

  // Cursor writes generated images into an `assets/` subdirectory that will not
  // exist on a first generation, so the parent chain is created here — after
  // the permission, so a refusal leaves no directories behind.
  const directory = path.dirname(contained.path)
  const failure = (error: unknown) => {
    // Most often something already occupies a path component (ENOTDIR).
    // Say which path is blocked; the raw errno alone tells the model nothing.
    const reason = errorMessage(error)
    trace(`image save: write failed path=${JSON.stringify(contained.path)} reason=${reason}`)
    return new Error(
      `Could not save the ${image.artifact ?? "generated image"} to ${contained.path}: ${reason}. `
      + `Check that ${directory} is a writable directory.`,
    )
  }
  try {
    fs.mkdirSync(directory, { recursive: true })
  } catch (error) {
    throw failure(error)
  }
  let fd: number
  try {
    fd = fs.openSync(
      contained.path,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      image.inputPath || image.artifact ? 0o600 : 0o666,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw failure(error)
    if (!holdsBytes(contained.path, image.data)) {
      trace(`image save: name taken by other content path=${JSON.stringify(contained.path)}; choosing another`)
      return "taken"
    }
    trace(`image save: already holds these bytes path=${JSON.stringify(contained.path)}; nothing rewritten`)
    return { path: reported, result: savedResult(editPattern, reported, image) }
  }
  let created: fs.BigIntStats | undefined
  try {
    created = fs.fstatSync(fd, { bigint: true })
  } catch { /* without its identity the file is left in place on failure */ }
  try {
    fs.writeFileSync(fd, image.data)
  } catch (error) {
    try { fs.closeSync(fd) } catch { /* reported below */ }
    removeIfCreated(contained.path, created)
    throw failure(error)
  }
  try {
    fs.closeSync(fd)
  } catch (error) {
    removeIfCreated(contained.path, created)
    throw failure(error)
  }
  trace(
    `image save: wrote path=${JSON.stringify(contained.path)} ` +
      `bytes=${image.data.length} mime=${image.mime}`,
  )
  return { path: reported, result: savedResult(editPattern, reported, image) }
}

function savedResult(editPattern: string, savedPath: string, image: PendingCursorImage): ImageSaveResult {
  // No `attachments`, deliberately. OpenCode gates media-in-tool-result on an
  // allowlist of `model.api.npm` values (@ai-sdk/anthropic, @ai-sdk/openai, …)
  // that no third-party provider can join, so an image attachment is always
  // "extracted to be sent as a separate user message" (message-v2.ts:299-305).
  // That trailing user message makes the next turn stop looking like a tool
  // continuation, so the provider opens a fresh Run and Cursor never receives
  // the write result it is waiting for — observed live: the Run was superseded
  // with pending=1 and a full 1.7 MB rebase was paid. Text only keeps the
  // held-Run contract intact; the file is on disk and Cursor holds the image
  // server-side already.
  return {
    title: image.artifact || image.inputPath ? savedPath : editPattern,
    output: `Saved ${image.artifact ?? "image"} to ${savedPath} (${image.data.length} bytes).`,
    bytes: image.data.length,
  }
}
