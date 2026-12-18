/**
 * The WriteResults this provider sends for Cursor write execs. A refusal or a
 * failure never names a path the model could take for a written file. A
 * success names the file that was actually written, with its real size: for an
 * image, only this provider's own saver can prove that (its receipt), never a
 * host tool's text; for text, the host's finished write on disk.
 */

import fs from "node:fs"
import path from "node:path"
import { IMAGE_PERMISSION_DENIED_PREFIX } from "./image-save.js"
import { takeCursorImageSaveReceipt, type CursorImageSaveReceipt } from "./image-staging.js"
import { encodeMessage } from "./protocol/messages.js"
import type { CursorSession } from "./session.js"

function writeResultFrame(execId: number, writeResult: Record<string, unknown>, extra: Record<string, unknown> = {}): Uint8Array {
  return encodeMessage("AgentClientMessage", { exec_client_message: { id: execId, ...extra, write_result: writeResult } })
}

/** `WriteResult.rejected` without a path field, shaped like the exec refusals it replaces: nothing was written. */
export function writeRejectedFrame(execId: number, reason: string): Uint8Array {
  return writeResultFrame(execId, { rejected: { reason } }, { local_execution_time_ms: 0 })
}

/** Cursor's own `permission_denied` variant, which its agent branches on, without a path field. */
export function writePermissionDeniedFrame(execId: number, reason: string): Uint8Array {
  return writeResultFrame(execId, { permission_denied: { operation: "write", error: reason, is_readonly: false } })
}

export function writeErrorFrame(execId: number, error: string): Uint8Array {
  return writeResultFrame(execId, { error: { error } })
}

export function writeSuccessFrame(execId: number, written: { path: string; bytes: number; lines: number }): Uint8Array {
  return writeResultFrame(execId, { success: { path: written.path, lines_created: written.lines, file_size: written.bytes } })
}

/**
 * Claim the one final result a Cursor exec may get from this Run. False when it
 * already has one, so a frame dispatched again never answers twice.
 */
export function claimFinalWriteResult(session: CursorSession, execId: number): boolean {
  const answered = session.finalWriteResults ??= new Set<number>()
  if (answered.has(execId)) return false
  answered.add(execId)
  return true
}

export type ImageSaveOutcome =
  | { kind: "saved"; receipt: CursorImageSaveReceipt }
  | { kind: "denied"; reason: string }
  | { kind: "failed"; reason: string }

/**
 * What the host's run of the save tool achieved. Only a clean result with a
 * receipt from this provider's saver for this handle and session proves a
 * file; a host tool that only shares the name, or returns text claiming a
 * save, leaves none. A refusal, an interruption or an error is never turned
 * into a success, even when a receipt exists; the receipt is spent either way.
 */
export function imageSaveOutcome(input: {
  imageId: unknown
  sessionId: string | undefined
  error?: string
  refusal?: string
  interrupted?: boolean
}): ImageSaveOutcome {
  const receipt = typeof input.imageId === "string" ? takeCursorImageSaveReceipt(input.imageId, input.sessionId) : undefined
  const error = input.error?.trim()
  if (input.refusal === "permission_denied" || error?.includes(IMAGE_PERMISSION_DENIED_PREFIX)) {
    return { kind: "denied", reason: error?.replace(IMAGE_PERMISSION_DENIED_PREFIX, "").trim() || "permission was refused" }
  }
  if (error) return { kind: "failed", reason: error }
  if (input.interrupted) return { kind: "failed", reason: "the save was interrupted" }
  if (input.refusal) return { kind: "failed", reason: "the save was refused" }
  if (receipt) return { kind: "saved", receipt }
  const label = typeof input.imageId === "string" && input.imageId.startsWith("cursor-artifact-") ? "artifact" : "image"
  return { kind: "failed", reason: `no ${label} was saved by this provider's saver` }
}

export function imageSaveResultFrame(execId: number, outcome: ImageSaveOutcome, label: "image" | "artifact" = "image"): Uint8Array {
  switch (outcome.kind) {
    case "saved":
      return writeSuccessFrame(execId, { path: outcome.receipt.path, bytes: outcome.receipt.bytes, lines: 0 })
    case "denied":
      return writePermissionDeniedFrame(execId, outcome.reason)
    case "failed":
      return writeErrorFrame(execId, `The ${label} was not saved: ${outcome.reason}`)
  }
}

/** Lines of text, a final line break ending the last line rather than starting another. */
function countLines(text: string): number {
  if (!text) return 0
  let breaks = 0
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) breaks++
  return text.endsWith("\n") ? breaks : breaks + 1
}

/** UTF-8 size and line count of text Cursor asked to write, kept for its receipt. */
export function writtenTextMetadata(content: string): { writtenBytes: number; writtenLines: number } {
  return { writtenBytes: Buffer.byteLength(content, "utf8"), writtenLines: countLines(content) }
}

/**
 * WriteSuccess for a text write the host finished. The size is the file's
 * real size when it is a local file inside the workspace, otherwise the UTF-8
 * size of the content Cursor sent; never the length of the host's message.
 */
export function textWriteSuccess(input: {
  path: string
  workspaceRoot?: string
  writtenBytes?: unknown
  writtenLines?: unknown
}): { path: string; lines_created: number; file_size: number } {
  const lines = typeof input.writtenLines === "number" ? input.writtenLines : 0
  let bytes = typeof input.writtenBytes === "number" ? input.writtenBytes : 0
  const root = input.workspaceRoot ? path.resolve(input.workspaceRoot) : undefined
  const absolute = root && input.path ? path.resolve(root, input.path) : undefined
  const relative = root && absolute ? path.relative(root, absolute) : undefined
  const local = absolute !== undefined && !/^[\\/]{2}/.test(absolute)
    && relative !== undefined && relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  if (local) {
    try {
      const stat = fs.statSync(absolute!)
      if (stat.isFile()) bytes = stat.size
    } catch { /* the content's size stands */ }
  }
  return { path: input.path, lines_created: lines, file_size: bytes }
}
