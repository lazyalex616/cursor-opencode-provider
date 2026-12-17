/**
 * The one router for Cursor's binary writes: gather the write's evidence once,
 * decide it (`src/write-decision.ts`), and turn the decision and the
 * session's policy into the single action the pump takes. Only an
 * evidence-complete echo of this turn's attachment into the managed assets
 * folder is skipped silently; every other write is saved through this
 * provider's own saver with the host's permission, or refused explicitly.
 */

import fs from "node:fs"
import path from "node:path"
import { imageContentHash } from "./image-bytes.js"
import { CURSOR_IMAGE_ASSETS_DIR, remapCursorImageWritePath } from "./protocol/generate-image.js"
import type { RunHistoryImages } from "./protocol/sent-history-images.js"
import { writeStepKind, type WriteStepEvidence } from "./run-frames.js"
import {
  buildWriteEvidence,
  decideWrite,
  type ManagedTargetCheck,
  type SupportedImageMime,
  type WriteDecision,
  type WriteEvidence,
} from "./write-decision.js"

export type BinaryWriteFacts = {
  evidence: WriteEvidence
  decision: WriteDecision
  hash: string
}

/**
 * A managed target exists only as a plain file in a plain assets folder (or
 * not yet). Called for nothing but a managed-asset candidate, which lies in
 * the provider's own project folder; text, external and UNC paths are never
 * looked at. Anything that cannot be confirmed counts against the target.
 */
export function confirmManagedTarget(absolute: string): ManagedTargetCheck {
  for (const [candidate, folder] of [[path.dirname(absolute), true], [absolute, false]] as const) {
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "ok"
      return "unconfirmed"
    }
    if (stat.isSymbolicLink()) return "link"
    if (folder ? !stat.isDirectory() : !stat.isFile()) return "unconfirmed"
  }
  return "ok"
}

export function collectBinaryWriteFacts(input: {
  data: Uint8Array
  requestedPath: string
  workspaceRoot: string
  projectDir: string
  step: WriteStepEvidence | undefined
  correlatedCall: boolean
  openGenerations: number
  writeArrival: number | undefined
  history: RunHistoryImages | undefined
  platform?: NodeJS.Platform
  confirm?: (absolute: string) => ManagedTargetCheck
}): BinaryWriteFacts {
  const hash = imageContentHash(input.data)
  const evidence = buildWriteEvidence({
    step: input.step ? writeStepKind(input.step) : "unreadable",
    data: input.data,
    imageHash: hash,
    requestedPath: input.requestedPath,
    workspaceRoot: input.workspaceRoot,
    projectDir: input.projectDir,
    ...(input.platform ? { platform: input.platform } : {}),
    correlatedCall: input.correlatedCall,
    openGenerations: input.openGenerations,
    writeArrival: input.writeArrival,
    origins: input.history?.origins ?? [],
    held: input.history ? [...input.history.held, ...input.history.checkpointed] : [],
    confirmManagedTarget: input.confirm ?? confirmManagedTarget,
  })
  return { evidence, decision: decideWrite(evidence), hash }
}

export type WritePolicy = {
  copyInputImages: boolean
  /** This provider's own saver is in the host catalog, and permitted on this turn. */
  saver: "ready" | "missing" | "not-permitted"
  /** Why edits are off for this session or turn (plan mode, denied edits), if they are. */
  editsBlocked?: string
}

export type WritePlan =
  /** Answered without a file or a host step; the attachment stays in the conversation. */
  | { kind: "silent-echo"; decision: WriteDecision; target: string; hash: string; mime: SupportedImageMime }
  | { kind: "save-image"; decision: WriteDecision; target: string; hash: string; mime: SupportedImageMime; inputCopy: boolean }
  | { kind: "refuse"; decision: WriteDecision; reason: string; label: string; inputCopy: boolean }

const NOT_WRITTEN = "Nothing was written; do not retry this write with the same bytes."
export const SAVER_MISSING_REASON = `This OpenCode agent cannot save binary file content. ${NOT_WRITTEN}`
export const SAVER_NOT_PERMITTED_REASON = `This OpenCode agent cannot save binary file content on this turn. ${NOT_WRITTEN}`
export const UNSUPPORTED_BINARY_REASON =
  `Only PNG, JPEG, GIF and WebP images can be written from binary content, and these bytes are none of them. ${NOT_WRITTEN}`
export const SILENT_ECHO_REASON =
  "Automatic copies of attached images are off, so no file was written. The attached image is in this conversation."

export function unverifiedWriteReason(reason: string): string {
  return `Refusing a binary write whose origin or target could not be verified (${reason}). ${NOT_WRITTEN}`
}

const PLAIN_NAME = /^[^<>:"|?*\\/\x00-\x1f]+$/
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i

/**
 * Where a saved image goes. A managed or workspace target is kept exactly; an
 * external or relative one is rebased as `remapCursorImageWritePath` always
 * has; a suspect path keeps only a plain final name under the assets folder.
 */
function saveTarget(evidence: WriteEvidence, requestedPath: string, roots: { workspaceRoot: string; projectDir: string }): string {
  const { target } = evidence
  if (target.kind === "managed-asset" || target.kind === "workspace") return target.absolute
  if (target.kind !== "suspect") return remapCursorImageWritePath(requestedPath, roots)
  const name = requestedPath.split(/[\\/]/).filter(Boolean).at(-1) ?? ""
  const plain = PLAIN_NAME.test(name) && !/[. ]$/.test(name) && !RESERVED_NAME.test(name) && name !== "." && name !== ".."
  return path.join(path.resolve(roots.projectDir), CURSOR_IMAGE_ASSETS_DIR, plain ? name : "generated-image.png")
}

/** The action for a decided binary write under the session's policy. */
export function planBinaryWrite(input: {
  facts: BinaryWriteFacts
  requestedPath: string
  roots: { workspaceRoot: string; projectDir: string }
  policy: WritePolicy
}): WritePlan {
  const { facts, policy } = input
  const { decision, evidence } = facts
  const inputCopy = decision.kind === "input-echo"
  const refuse = (reason: string, label: string): WritePlan => ({ kind: "refuse", decision, reason, label, inputCopy })
  const mime = evidence.content.kind === "image" ? evidence.content.mime : undefined
  const saverRefusal = () => policy.saver === "missing"
    ? refuse(SAVER_MISSING_REASON, "binary write unsupported")
    : refuse(SAVER_NOT_PERMITTED_REASON, "binary write not permitted")
  switch (decision.kind) {
    case "input-echo": {
      if (evidence.target.kind !== "managed-asset" || !mime) return refuse(unverifiedWriteReason(decision.reason), "unverified image write")
      if (!policy.copyInputImages) {
        return { kind: "silent-echo", decision, target: evidence.target.absolute, hash: facts.hash, mime }
      }
      if (policy.editsBlocked) return refuse(policy.editsBlocked, "input image copy blocked")
      if (policy.saver !== "ready") return saverRefusal()
      return { kind: "save-image", decision, target: evidence.target.absolute, hash: facts.hash, mime, inputCopy: true }
    }
    case "generated-image":
    case "explicit-write":
      if (!mime) return refuse(UNSUPPORTED_BINARY_REASON, "unsupported binary write")
      if (policy.saver !== "ready") return saverRefusal()
      return {
        kind: "save-image", decision, target: saveTarget(evidence, input.requestedPath, input.roots),
        hash: facts.hash, mime, inputCopy: false,
      }
    case "unsupported-binary":
      return refuse(UNSUPPORTED_BINARY_REASON, "unsupported binary write")
    default:
      return refuse(unverifiedWriteReason(decision.reason), "unverified image write")
  }
}
