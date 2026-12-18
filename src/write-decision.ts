/**
 * What a Cursor binary write is, decided from one set of evidence.
 *
 * `buildWriteEvidence` turns the raw facts of a write (its bytes, the path
 * Cursor asked for exactly as it was sent, `part_of_another_tool_call`, open
 * GenerateImage calls, a claimed display call, and which image with identical
 * bytes was sent before the write arrived) into plain evidence; `decideWrite`
 * is a pure table over that evidence. Only an echo of an attachment this turn
 * sent, aimed by an exact absolute path at a direct child of the managed assets
 * folder, with no call, no generation and no write step, is a silent
 * candidate. Everything unknown, conflicting, merely similar, relative, or
 * resolved against a current drive or volume is never silent. Such an echo
 * aimed anywhere else but the workspace is refused, on every platform alike.
 */

import path from "node:path"
import { CURSOR_IMAGE_ASSETS_DIR } from "./protocol/generate-image.js"
import type { ImageOrigin } from "./protocol/sent-history-images.js"
import type { WriteStepKind } from "./run-frames.js"

import { sniffImageMime, type SupportedImageMime } from "./image-bytes.js"
export { sniffImageMime, type SupportedImageMime }

export type WriteContent =
  /** Text content: `file_text`, or bytes the parser accepted as text. Zero bytes is a real empty file. */
  | { kind: "text"; bytes: number }
  | { kind: "image"; mime: SupportedImageMime; bytes: number }
  | { kind: "binary"; bytes: number }

export type SuspectReason = "empty" | "traversal" | "nested" | "ambiguous" | "disguised" | "link" | "unconfirmed"

export type WriteTarget =
  /** An exact absolute path naming a direct child of `<projectDir>/assets`. */
  | { kind: "managed-asset"; name: string; absolute: string }
  | { kind: "workspace"; absolute: string }
  /** Anywhere else; a save rebases it onto the assets folder. */
  | { kind: "external"; absolute: string }
  /** A plain relative path: what it is relative to is Cursor's choice, not the path's. */
  | { kind: "relative" }
  | { kind: "suspect"; reason: SuspectReason }

export type SentImageSource = "user-turn" | "tool-result" | "history"
export type AttachmentMatch = SentImageSource | "none"

export type WriteEvidence = {
  step: WriteStepKind
  content: WriteContent
  target: WriteTarget
  /** The exec claims a display call the model can see (an explicit write). */
  correlatedCall: boolean
  openGenerations: number
  /** Where identical image bytes were sent from before the write arrived, strongest first. */
  attachment: AttachmentMatch
}

export type WriteDecisionKind =
  | "text"
  | "edit-step"
  | "input-echo"
  | "generated-image"
  | "generated-video"
  | "document-copy"
  | "explicit-write"
  | "unsupported-binary"
  | "uncertain"

export type WriteDecision = { kind: WriteDecisionKind; silentCandidate: boolean; reason: string }

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i
const WINDOWS_FORBIDDEN = /[<>"|?*\x00-\x1f]/

type RawShape = { relative: boolean } | { reason: SuspectReason }

/** Names that are not plain file or folder names, checked before any normalization. */
function nameProblem(names: string[], windows: boolean): SuspectReason | undefined {
  if (names.some((name) => name === "..")) return "traversal"
  // An empty name is a doubled or trailing separator, `.` a no-op segment: both normalize away.
  if (names.some((name) => name === "" || name === ".")) return "ambiguous"
  if (windows && names.some((name) => name.includes(":") || /[. ]$/.test(name)
    || WINDOWS_RESERVED.test(name) || WINDOWS_FORBIDDEN.test(name))) return "disguised"
  return undefined
}

function posixShape(requested: string): RawShape {
  if (requested.includes("\\")) return { reason: "ambiguous" }
  const relative = !requested.startsWith("/")
  const names = (relative ? requested : requested.slice(1)).split("/")
  const problem = nameProblem(names, false)
  return problem ? { reason: problem } : { relative }
}

function windowsShape(requested: string): RawShape {
  // \\?\ and \\.\ name devices and namespaces, not files under a root.
  if (/^[\\/]{2}[?.](?:[\\/]|$)/.test(requested)) return { reason: "disguised" }
  let body: string
  let relative = false
  if (/^[\\/]{2}[^\\/]/.test(requested)) {
    body = requested.slice(2)
  } else if (/^[A-Za-z]:/.test(requested)) {
    // `C:name` is relative to drive C's current folder.
    if (!/^[A-Za-z]:[\\/]/.test(requested)) return { reason: "ambiguous" }
    body = requested.slice(3)
  } else if (/^[\\/]/.test(requested)) {
    // `\name` is relative to the current drive.
    return { reason: "ambiguous" }
  } else {
    body = requested
    relative = true
  }
  const problem = nameProblem(body.split(/[\\/]/), true)
  return problem ? { reason: problem } : { relative }
}

/**
 * Classify the path Cursor asked for, exactly as sent and before any remap or
 * normalization: a path whose meaning depends on normalization, the current
 * drive or volume, or a separator style is never a managed asset.
 */
export function classifyWriteTarget(
  requested: string,
  roots: { workspaceRoot: string; projectDir: string },
  options: { platform?: NodeJS.Platform } = {},
): WriteTarget {
  const windows = (options.platform ?? process.platform) === "win32"
  const api = windows ? path.win32 : path.posix
  if (!requested.trim()) return { kind: "suspect", reason: "empty" }
  if (requested.includes("\0")) return { kind: "suspect", reason: "disguised" }
  const shape = windows ? windowsShape(requested) : posixShape(requested)
  if ("reason" in shape) return { kind: "suspect", reason: shape.reason }
  if (shape.relative) return { kind: "relative" }
  const absolute = api.resolve(requested)
  // `path.win32.relative` ignores case, so containment is a prefix test on resolved paths.
  const drive = (value: string) => windows ? value.replace(/^[a-z]:/, (letter) => letter.toUpperCase()) : value
  const inside = (root: string, target: string, caseless: boolean) => {
    const [base, full] = caseless ? [root.toLowerCase(), target.toLowerCase()] : [drive(root), drive(target)]
    const prefix = base.endsWith(api.sep) ? base : base + api.sep
    return full.length > prefix.length && full.startsWith(prefix) ? drive(target).slice(prefix.length) : undefined
  }
  const assets = api.join(api.resolve(roots.projectDir), CURSOR_IMAGE_ASSETS_DIR)
  const inAssets = inside(assets, absolute, false)
  if (inAssets !== undefined) {
    if (inAssets.includes(api.sep)) return { kind: "suspect", reason: "nested" }
    return { kind: "managed-asset", name: inAssets, absolute }
  }
  // On a case-insensitive filesystem a differently cased path names the same folder.
  if (windows && inside(assets, absolute, true) !== undefined) return { kind: "suspect", reason: "ambiguous" }
  if (roots.workspaceRoot && inside(api.resolve(roots.workspaceRoot), absolute, windows) !== undefined) {
    return { kind: "workspace", absolute }
  }
  return { kind: "external", absolute }
}

const ATTACHMENT_STRENGTH: readonly AttachmentMatch[] = ["user-turn", "tool-result", "history"]

/**
 * Where identical bytes came from. A tagged image counts only when it was sent
 * before the write arrived; without the write's arrival none can be shown to.
 * Images the conversation already held are history.
 */
export function attachmentMatch(
  hash: string | undefined,
  origins: readonly ImageOrigin[],
  held: readonly string[],
  writeArrival: number | undefined,
): AttachmentMatch {
  if (!hash) return "none"
  const sources = new Set<AttachmentMatch>()
  for (const origin of origins) {
    if (origin.hash === hash && writeArrival !== undefined && origin.afterArrival < writeArrival) sources.add(origin.source)
  }
  if (held.includes(hash)) sources.add("history")
  return ATTACHMENT_STRENGTH.find((source) => sources.has(source)) ?? "none"
}

export type ManagedTargetCheck = "ok" | "link" | "unconfirmed"

export type WriteEvidenceInput = {
  step: WriteStepKind
  /** Binary bytes; undefined for a text write. */
  data?: Uint8Array
  textBytes?: number
  requestedPath: string
  workspaceRoot: string
  projectDir: string
  platform?: NodeJS.Platform
  correlatedCall: boolean
  openGenerations: number
  imageHash?: string
  /** Transport arrival of the write frame (`frameArrival`). */
  writeArrival?: number
  origins: readonly ImageOrigin[]
  /** Hashes of images the conversation held before this turn. */
  held: readonly string[]
  /**
   * Looks at a managed-asset target on disk, and only at one: "ok" when neither
   * the assets folder nor the file is a link or anything but what it should be.
   * Without it a managed target counts as unconfirmed.
   */
  confirmManagedTarget?: (absolute: string) => ManagedTargetCheck
}

export function buildWriteEvidence(input: WriteEvidenceInput): WriteEvidence {
  const mime = input.data ? sniffImageMime(input.data) : undefined
  const content: WriteContent = !input.data
    ? { kind: "text", bytes: input.textBytes ?? 0 }
    : mime ? { kind: "image", mime, bytes: input.data.length } : { kind: "binary", bytes: input.data.length }
  let target = classifyWriteTarget(input.requestedPath, input, input.platform ? { platform: input.platform } : {})
  if (target.kind === "managed-asset" && content.kind === "image") {
    const check = input.confirmManagedTarget?.(target.absolute) ?? "unconfirmed"
    if (check !== "ok") target = { kind: "suspect", reason: check }
  }
  return {
    step: input.step,
    content,
    target,
    correlatedCall: input.correlatedCall,
    openGenerations: input.openGenerations,
    attachment: content.kind === "image"
      ? attachmentMatch(input.imageHash, input.origins, input.held, input.writeArrival)
      : "none",
  }
}

const decision = (kind: WriteDecisionKind, reason: string): WriteDecision =>
  ({ kind, silentCandidate: kind === "input-echo", reason })

/** The decision table. Earlier rows win; only one row can yield a silent candidate. */
export function decideWrite(evidence: WriteEvidence): WriteDecision {
  const { step, content, target } = evidence
  if (step === "contradictory" || step === "unreadable" || step === "unknown") return decision("uncertain", `step-${step}`)
  if (step === "edit") return content.kind === "text" ? decision("edit-step", "step-edit") : decision("uncertain", "edit-step-with-binary")
  if (content.kind === "text") {
    return step === "generate-image" ? decision("uncertain", "generate-step-with-text") : decision("text", "text-content")
  }
  if (content.kind === "binary") return decision("unsupported-binary", "not-a-supported-image")
  if (step === "generate-image") return decision("generated-image", "step-generate-image")
  // Which open generation wrote it is unknown, but it is one of them: never discard a possible output.
  if (evidence.openGenerations > 1) return decision("generated-image", "several-generations-open")
  if (evidence.correlatedCall) return decision("explicit-write", "correlated-call")
  if (evidence.openGenerations === 1) return decision("generated-image", "open-generation")
  // With no call, generation or write step, this turn's attachment is Cursor's own copy whatever path it names.
  // Only the exact managed folder or the workspace can be verified; anywhere else it is refused before the
  // path's shape is judged, so one platform's reading of a path cannot turn the refusal into a save.
  if (evidence.attachment === "user-turn" && target.kind !== "managed-asset" && target.kind !== "workspace"
    && !(target.kind === "suspect" && (target.reason === "link" || target.reason === "unconfirmed"))) {
    return decision("uncertain", "attachment-copy-unverified-target")
  }
  if (target.kind === "suspect") return decision("uncertain", `target-${target.reason}`)
  if (evidence.attachment === "user-turn") {
    return target.kind === "managed-asset"
      ? decision("input-echo", "this-turn-attachment-in-managed-assets")
      : decision("explicit-write", "attachment-bytes-in-workspace")
  }
  if (evidence.attachment !== "none" && target.kind === "managed-asset") {
    return decision("uncertain", `match-from-${evidence.attachment}`)
  }
  if (target.kind === "workspace") return decision("explicit-write", "workspace-target")
  return decision("uncertain", "uncorrelated-image")
}
