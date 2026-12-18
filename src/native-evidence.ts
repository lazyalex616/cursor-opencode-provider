import { channel } from "node:diagnostics_channel"
import { PACKAGE_NAME } from "./package-identity.js"
import { imageContentHash } from "./image-bytes.js"
import { readAllFieldsStrict } from "./protocol/struct.js"
import { extractProtobufSubmessage } from "./protocol/tool-call-bridge.js"
import { asRecord, stringOrEmpty } from "./values.js"

// Only an explicit in-process subscriber can collect these structural facts.
// Never publish a frame, file, argument, raw error, prompt or upload location.
export const mediaEvidence = channel(`${PACKAGE_NAME}.media:${new URL(".", import.meta.url).href}`)
const names = ["Read", "ReadFile", "read_file", "ReadPdf", "ReadPDF", "read_pdf", "ReadPdfPages", "pdf_read",
  "WatchVideo", "watchVideo", "watch_video", "ReadVideo", "video_read", "VideoRead", "GenerateImage", "GenerateVideo",
  "generate_video", "read", "pages", "format", "pdf_mode", "VideoReview", "videoReview", "ViewVideo", "AnalyzeVideo"]

function catalogNames(text: string) {
  if (text.length > 512 * 1024) return []
  let value: unknown
  try { value = JSON.parse(text) } catch { return [] }
  const payload = asRecord(value)
  const entries = Array.isArray(value) ? value : Array.isArray(payload?.tools) ? payload.tools : [payload?.tool ?? value]
  return entries.map(item => typeof item === "string" ? item : stringOrEmpty(asRecord(item)?.tool ?? asRecord(item)?.name ?? asRecord(item)?.toolName))
    .filter(name => names.includes(name))
}

export function observeMediaWire(owner: string | undefined, kind: "run" | "handoff" | "read" | "display", wire: Uint8Array,
  call?: unknown) {
  if (!owner || !mediaEvidence.hasSubscribers) return
  try {
    const session = imageContentHash(Buffer.from(owner)).slice(0, 12)
    if (kind === "run" || kind === "handoff") {
      if (kind === "handoff") {
        const state = extractProtobufSubmessage(wire, [1, 1])
        const action = extractProtobufSubmessage(wire, [1, 2, 1])
        mediaEvidence.publish({ session, kind, retainedTurns: state && readAllFieldsStrict(state)?.filter(f => f.fn === 8).length,
          history: action && readAllFieldsStrict(action)?.filter(f => f.fn === 4).length })
      }
      const selection = extractProtobufSubmessage(wire, [1, 2, 1, 1, 3])
      if (!selection) return
      for (const field of readAllFieldsStrict(selection) ?? []) {
        if (!field.bytes || ![1, 23, 25].includes(field.fn)) continue
        const data = extractProtobufSubmessage(field.bytes, [8])
        const model = extractProtobufSubmessage(wire, [1, 9, 1])
        const modelId = model ? Buffer.from(model).toString("utf8") : ""
        if (data) mediaEvidence.publish({ session, kind, tag: field.fn, bytes: data.byteLength, hash: imageContentHash(data),
          model: /^(?:gemini-|gpt-)[a-z0-9.-]{1,40}$/.test(modelId) ? modelId : "other" })
      }
      return
    }
    if (kind === "read") {
      const data = extractProtobufSubmessage(wire, [2, 7, 1, 5])
      if (data) mediaEvidence.publish({ session, kind, bytes: data.byteLength, hash: imageContentHash(data) })
      const result = extractProtobufSubmessage(wire, [2, 11, 1])
      if (result) for (const item of readAllFieldsStrict(result) ?? []) {
        if (item.fn !== 1 || !item.bytes) continue
        const image = extractProtobufSubmessage(item.bytes, [2, 1])
        if (image) mediaEvidence.publish({ session, kind: "tool-image", bytes: image.byteLength, hash: imageContentHash(image) })
      }
      return
    }
    const raw = extractProtobufSubmessage(wire, [1, 3, 2])
    if (!raw) return
    const tags = (readAllFieldsStrict(raw) ?? []).map(f => f.fn)
    const lookup = asRecord(asRecord(call)?.get_mcp_tools_tool_call)
    if (lookup) {
      const args = asRecord(lookup.args)
      const result = asRecord(lookup.result)
      const success = asRecord(result?.success)
      const name = stringOrEmpty(args?.tool_name)
      const content = stringOrEmpty(success?.content)
      const message = stringOrEmpty(asRecord(result?.error)?.error) || content
      mediaEvidence.publish({ session, kind: "lookup", cursor: args?.server === "cursor",
        tool: names.includes(name) ? name : "other", status: result?.error ? "error" : success ? "success" : "empty",
        missing: /not found in namespace|no tools (matched|found)/i.test(message),
        direct: /already available directly/i.test(message), listed: catalogNames(content),
        spilled: !!success?.output_file_path, matches: names.filter(key => new RegExp(`\\b${key}\\b`).test(content)) })
    } else {
      const read = extractProtobufSubmessage(raw, [8, 2, 1])
      const parts = read ? (readAllFieldsStrict(read) ?? []).map(f => [f.fn, f.bytes?.byteLength]) : undefined
      mediaEvidence.publish({ session, kind, tags, parts })
    }
  } catch { /* Observations must not change delivery or replay. */ }
}
