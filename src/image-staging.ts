/**
 * Staging for images Cursor generated server-side.
 *
 * Cursor's GenerateImage runs on its servers and hands the client finished
 * bytes. OpenCode's `write` tool takes a string and additionally BOM-splits,
 * diffs, and runs `Format.file()` on what it writes, so image bytes cannot pass
 * through it — the bytes have to be written by provider code.
 *
 * That write still must raise OpenCode's permission, and `ctx.ask` is only
 * reachable inside a plugin tool's `execute`. So the bytes wait here, keyed by
 * a single-use id, and the tool that commits them takes only that id: no path
 * and no content ever crosses the tool boundary. A tool visible in the catalog
 * therefore cannot be used to write arbitrary bytes anywhere — it can only
 * commit an image this provider already received, or do nothing.
 *
 * Approach adapted from jkalasas/opencode-antigravity-image (MIT), which
 * established writing image bytes from inside a plugin tool rather than through
 * the host's text `write`. No code was copied; the permission gate, the
 * handle-only tool surface, and the containment checks are this provider's.
 */

import { randomUUID } from "node:crypto"
import path from "node:path"
import { processShared } from "./process-shared.js"

export type PendingCursorImage = {
  id: string
  /** Additional native binaries share the byte/receipt limits, with distinct commit authority. */
  artifact?: "document" | "video"
  /** The current user explicitly needs an attachment file for another tool. */
  inputPath?: boolean
  /** Absolute target, already remapped onto a real location under this host. */
  path: string
  /** Host project folder the target was mapped into; an allowed write root. */
  projectDir?: string
  mime: string
  data: Uint8Array
  /** OpenCode session that may commit this image. */
  sessionId?: string
  createdAt: number
  /** Staging order in this process; an image's name is reserved only against images staged after it. */
  order?: number
  /** Nothing will read this save's receipt: its Run closed or Cursor withdrew the write. */
  receiptReleased?: boolean
}

export type StageCursorImageInput = {
  inputPath?: boolean
  path: string
  projectDir?: string
  mime: string
  data: Uint8Array
  sessionId?: string
}

/** Cursor's own edit ceiling is 50 MB; images are far smaller in practice. */
export const MAX_STAGED_IMAGE_BYTES = 50 * 1024 * 1024
/** A staged image is committed within one tool round-trip or it is stale. */
export const STAGED_IMAGE_TTL_MS = 10 * 60_000
/**
 * Bounds retained payload bytes across pending images and saves in progress.
 * Capacity is checked before issuing a handle; later writes cannot evict it.
 */
export const MAX_RETAINED_IMAGE_BYTES = 8 * MAX_STAGED_IMAGE_BYTES

// Some hosts load the model and the image-save subpath in separate module
// graphs. Keep the one-use handles in the process registry so both graphs see
// the same staged bytes. The UUID handle remains the only tool input.
const pending = processShared("pending-images", () => new Map<string, PendingCursorImage>())
/** Claimed images whose save, permission wait included, has not finished; they keep their path. */
const saving = processShared("saving-images", () => new Map<string, PendingCursorImage>())
const staged = processShared("image-staging-order.v1", () => ({ last: 0 }))

/**
 * What this provider's own saver wrote for a handle: the file it actually
 * created and its size. Only `executeCursorImageSave` records one, so a host
 * tool that merely shares the saver's name, or reports success in text, can
 * never produce a success receipt.
 */
export type CursorImageSaveReceipt = {
  id: string
  path: string
  bytes: number
  sessionId?: string
  savedAt: number
}
/** Receipts are read once, by the delivery of the save's result; stale ones go. */
export const IMAGE_SAVE_RECEIPT_TTL_MS = STAGED_IMAGE_TTL_MS
/**
 * Unread receipts plus saves in progress. A save reserves its receipt's place
 * when it is claimed, so an unread receipt is never pushed out to make room:
 * a lost receipt would report a written file as not written.
 */
export const MAX_IMAGE_SAVE_RECEIPTS = 256
const receipts = processShared("image-save-receipts", () => new Map<string, CursorImageSaveReceipt>())

function dropStaleReceipts(now: number): void {
  for (const [id, entry] of receipts) {
    if (now - entry.savedAt > IMAGE_SAVE_RECEIPT_TTL_MS) receipts.delete(id)
  }
}

export function recordCursorImageSaveReceipt(receipt: CursorImageSaveReceipt): void {
  dropStaleReceipts(receipt.savedAt)
  if (saving.get(receipt.id)?.receiptReleased) return
  receipts.set(receipt.id, receipt)
}

/** The receipt for `id`, once, and only to the session that staged the image. */
export function takeCursorImageSaveReceipt(
  id: string,
  sessionId: string | undefined,
  now = Date.now(),
): CursorImageSaveReceipt | undefined {
  const receipt = receipts.get(id)
  if (!receipt) return undefined
  if (receipt.sessionId !== sessionId) return undefined
  receipts.delete(id)
  return now - receipt.savedAt > IMAGE_SAVE_RECEIPT_TTL_MS ? undefined : receipt
}

/**
 * No one will read the receipt for `id`: the Run that would have closed, or
 * Cursor withdrew the write. Frees its place now, or as soon as a save still
 * running finishes. An unanswered native artifact belongs to that Run only.
 */
export function releaseCursorImageSaveReceipt(id: string): void {
  receipts.delete(id)
  const image = saving.get(id) ?? pending.get(id)
  if (image) image.receiptReleased = true
  if (image?.artifact) pending.delete(id)
}

export class ImageSaveReceiptNoRoomError extends Error {
  constructor() {
    super(
      `No room to record this save's result: ${MAX_IMAGE_SAVE_RECEIPTS} saves are running or waiting for their receipt `
        + "to be read. Nothing was written; retry once they are delivered.",
    )
    this.name = "ImageSaveReceiptNoRoomError"
  }
}

export class StagedImageTooLargeError extends Error {
  constructor(bytes: number) {
    super(`Generated image is ${bytes} bytes, above the ${MAX_STAGED_IMAGE_BYTES} byte limit`)
    this.name = "StagedImageTooLargeError"
  }
}

export class StagedImageNoRoomError extends Error {
  constructor(bytes: number) {
    super(
      `No room to hold this ${bytes} byte image until it is saved: pending images and saves in progress `
        + `fill the ${MAX_RETAINED_IMAGE_BYTES} byte budget. Save or discard existing images before retrying.`,
    )
    this.name = "StagedImageNoRoomError"
  }
}

/**
 * Reclaim abandoned, expired handoffs, then admit only bytes we can retain.
 * Issued handles are owned writes, not cache entries: never evict an unexpired
 * image to admit a later one. Claimed saves stay charged through permission
 * waits until finishCursorImageSave releases them, and never expire here.
 * Compute from the shared maps so separate module graphs cannot drift.
 */
function ensureImageCapacity(now: number, incoming: number): void {
  let total = incoming
  for (const [id, image] of pending) {
    if (now - image.createdAt > STAGED_IMAGE_TTL_MS) {
      pending.delete(id)
      continue
    }
    total += image.data.length
  }
  for (const image of saving.values()) {
    total += image.data.length
  }
  if (total > MAX_RETAINED_IMAGE_BYTES) throw new StagedImageNoRoomError(incoming)
}

/** Hold generated bytes and return the handle the commit tool will be given. */
export function stageCursorImage(input: StageCursorImageInput, now = Date.now()): string {
  return stageBinary(input, now)
}

export function stageCursorArtifact(input: StageCursorImageInput & {
  mime: "application/pdf" | "video/mp4"; sessionId: string; projectDir: string
}, now = Date.now()): string {
  if (!input.sessionId || !input.projectDir) throw new Error("Missing native artifact owner")
  if (!input.data.length || input.data.length > MAX_STAGED_IMAGE_BYTES) {
    throw new Error(`Native artifact must be between 1 and ${MAX_STAGED_IMAGE_BYTES} bytes`)
  }
  return stageBinary(input, now, input.mime === "application/pdf" ? "document" : "video")
}

function stageBinary(input: StageCursorImageInput, now: number, artifact?: PendingCursorImage["artifact"]): string {
  if (input.data.length > MAX_STAGED_IMAGE_BYTES) {
    throw new StagedImageTooLargeError(input.data.length)
  }
  ensureImageCapacity(now, input.data.length)
  const id = `cursor-${artifact ? "artifact" : "image"}-${randomUUID()}`
  pending.set(id, {
    id,
    ...(artifact ? { artifact } : {}),
    ...(input.inputPath ? { inputPath: true } : {}),
    path: input.path,
    projectDir: input.projectDir,
    mime: input.mime,
    data: artifact || input.inputPath ? Uint8Array.from(input.data) : input.data,
    sessionId: input.sessionId,
    createdAt: now,
    order: ++staged.last,
  })
  return id
}

/** The staged image for `id` without claiming it, so a caller of the wrong session cannot burn the handle. */
export function peekPendingCursorImage(id: string): Readonly<PendingCursorImage> | undefined {
  return pending.get(id)
}

/**
 * Claim a staged image. Single use: a replayed or guessed id finds nothing, so
 * the commit tool cannot be driven twice or by a caller that never had a real
 * handle. The claimed image keeps its path reserved until
 * {@link finishCursorImageSave}, and its receipt's place is reserved with it;
 * without such a place the image is dropped before anything is written.
 */
export function takePendingCursorImage(
  id: string,
  now = Date.now(),
): PendingCursorImage | undefined {
  const image = pending.get(id)
  if (!image) return undefined
  pending.delete(id)
  if (now - image.createdAt > STAGED_IMAGE_TTL_MS) return undefined
  dropStaleReceipts(now)
  if (receipts.size + saving.size >= MAX_IMAGE_SAVE_RECEIPTS) throw new ImageSaveReceiptNoRoomError()
  saving.set(id, image)
  return image
}

/** The save of a claimed image ended, written or not; its path is free again. */
export function finishCursorImageSave(id: string): void {
  saving.delete(id)
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.length)
    .equals(Buffer.from(b.buffer, b.byteOffset, b.length))
}

/**
 * An image staged earlier, saved or not yet, reserves `target` for different
 * bytes. Only earlier ones do: two images staged for one name would otherwise
 * each step aside for the other and leave the name empty. An image without an
 * order (staged by an older module copy) counts as earlier.
 */
export function reservedByOtherImage(target: string, data: Uint8Array, selfId: string): boolean {
  const self = pending.get(selfId) ?? saving.get(selfId)
  const selfOrder = self?.order ?? Number.POSITIVE_INFINITY
  for (const image of [...pending.values(), ...saving.values()]) {
    if (image.id === selfId || image.path !== target || sameBytes(image.data, data)) continue
    if ((image.order ?? 0) < selfOrder) return true
  }
  return false
}

/** Names tried beside a taken one before an image is refused rather than overwrite a file. */
export const MAX_DISTINCT_IMAGE_NAMES = 100

/**
 * Images often share a file name (three different `cvs.png`, two generated
 * `fox.png`). Attempt `n` of a name taken by other bytes is
 * `<name>-<hash12><ext>`, then `<name>-<hash12>-<n><ext>`; the receipt reports
 * whichever name the save actually created.
 */
export function distinctImageName(target: string, hash: string, attempt: number): string {
  if (attempt <= 0) return target
  const extension = path.extname(target)
  const stem = `${target.slice(0, target.length - extension.length)}-${hash.slice(0, 12)}`
  return `${stem}${attempt === 1 ? "" : `-${attempt}`}${extension}`
}

/** Drop a staged image whose turn ended without committing it. */
export function discardPendingCursorImage(id: string): void {
  pending.delete(id)
}

/** Test seam. */
export function clearPendingCursorImages(): void {
  pending.clear()
  saving.clear()
  receipts.clear()
}

export function pendingCursorImageCount(): number {
  return pending.size
}

export function imageSaveReceiptCount(): number {
  return receipts.size
}
