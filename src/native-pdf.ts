import path from "node:path"
import { fileURLToPath } from "node:url"
import { chmodSync, existsSync, statSync } from "node:fs"
import { imageContentHash, sniffImageMime } from "./image-bytes.js"
import { MAX_CURSOR_IMAGE_INPUT_BYTES, type CursorImageInput } from "./image-input.js"
import { runByteWorker } from "./subprocess.js"
import { asRecord } from "./values.js"

/** The reader built for this platform by `scripts/build-pdf.mjs`. Without it, PDFs go out as the original document only. */
const binary = fileURLToPath(new URL(
  `../dist/pdf-reader/${process.platform}-${process.arch}/cursor-pdf-reader${process.platform === "win32" ? ".exe" : ""}`,
  import.meta.url,
))
export const pdfReaderInstalled = () => existsSync(binary)

/** A package packed on Windows records no execute bits, so a POSIX install
 * gets the reader as 0644. Restore them before the first spawn. */
export function ensureExecutable(file: string, platform = process.platform) {
  if (platform === "win32") return
  try {
    const mode = statSync(file).mode & 0o7777
    if ((mode & 0o111) !== 0o111) chmodSync(file, mode | 0o111)
  } catch { /* The spawn reports a reader that still cannot start. */ }
}

let readerChecked = false
export const PDF_READ_GUIDANCE = "For PDFs, try Cursor's native ReadFile first. If it only returns text and visual content is needed, " +
  "request the actual pages using the OpenCode read tool (namespace opencode, toolName read) with the same path, " +
  "format 'image' and pages such as '2' or '1-3'. Discover and invoke its advertised schema. The host supplies page images."

/** Extend just the model-facing read schema. OpenCode still executes its own
 * permission-checked read with the original path, offset and limit. */
export function pdfReadDefinition(tool: { description: string; input: unknown }) {
  const schema = asRecord(tool.input)
  const props = asRecord(schema?.properties)
  if (!props || !("path" in props || "filePath" in props) || "pages" in props || "format" in props) return tool
  return {
    ...tool,
    description: `${tool.description}\nPDF: this read tool can return page images even when Cursor ReadFile exposes text only.`,
    input: { ...schema, properties: { ...props,
      pages: { type: "string", description: "PDF pages, one-based: 3, 1-5, 10-, or 2,4. Required above 10 pages. Maximum 20 per call." },
      format: { type: "string", enum: ["image", "text"], description: "PDF output: image (default, visual pages) or text (text layer)." },
    } },
  }
}

export type PdfReadOptions = { pages?: unknown; format?: unknown }
type PdfRead = { output: string; images: CursorImageInput[]; imageHashes: string[]; bytes: number }

export function pdfArguments(input: PdfReadOptions): string[] {
  const { pages, format = "image" } = input
  if (format !== "image" && format !== "text") throw new Error("PDF format must be image or text")
  if (pages === undefined) return [format]
  if (typeof pages !== "string" || !pages.trim() || pages.length > 256 || /[^0-9, -]/.test(pages)) {
    throw new Error("PDF pages must be a one-based page range, for example 2 or 1-3")
  }
  return [format, pages]
}

export function parsePdfOutput(output: unknown, format: string, inputLength: number, budget: number): PdfRead {
  const result = asRecord(output)
  if (typeof result?.FileReadError === "string") throw new Error(result.FileReadError.slice(0, 350))
  if (format === "text") {
    const text = asRecord(result?.FileContent)?.raw_output
    if (typeof text !== "string" || text.length > 512 * 1024) throw new Error("Invalid PDF text result")
    return { output: text, images: [], imageHashes: [], bytes: 0 }
  }
  const rendered = asRecord(result?.PdfPageImages)
  const count = rendered?.total_pages
  const pages = rendered?.pages
  if (!Array.isArray(pages) || !pages.length || pages.length > 20 || rendered?.file_size !== inputLength
    || typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) throw new Error("Invalid PDF image result")
  const indices: number[] = []
  let bytes = 0
  const images = pages.map((value: unknown) => {
    const page = asRecord(value)
    const number = page?.page_number
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= (indices.at(-1) ?? 0) || number > count
      || page?.mime_type !== "image/jpeg" || typeof page.data !== "string") throw new Error("Invalid PDF page metadata")
    const data = Buffer.from(page.data, "base64")
    bytes += data.length
    if (bytes > budget || bytes > MAX_CURSOR_IMAGE_INPUT_BYTES) throw new Error("PDF exceeds the attachment budget. Request fewer pages.")
    if (sniffImageMime(data) !== "image/jpeg" || data.toString("base64") !== page.data) throw new Error("Invalid PDF page image")
    indices.push(number)
    return { data, mimeType: "image/jpeg", filename: `page-${number}.jpg` }
  })
  return {
    output: `[Read PDF: ${images.length} pages rendered (pages ${indices.join(", ")}). Total document: ${count} pages, ${inputLength} bytes]`,
    images, imageHashes: images.map(image => imageContentHash(image.data)), bytes,
  }
}

/** The worker receives the bytes that the host read has already returned. No
 * path from the model enters the process. Replies use MCP's actual image arm. */
export async function readPdfPages(data: Uint8Array, input: PdfReadOptions, budget: number, signal?: AbortSignal) {
  const args = pdfArguments(input)
  if (!pdfReaderInstalled()) throw new Error("The Grok Build PDF reader is not installed for this provider")
  if (!readerChecked) { ensureExecutable(binary); readerChecked = true }
  const output = await runByteWorker(binary, args, data, {
    cwd: path.dirname(binary), signal, timeoutMs: 60_000, maxOutput: 29 * 1024 * 1024,
  })
  signal?.throwIfAborted()
  let value: unknown
  try { value = JSON.parse(output.toString("utf8")) } catch { throw new Error("Incomplete PDF reader response") }
  return parsePdfOutput(value, args[0]!, data.length, budget)
}
