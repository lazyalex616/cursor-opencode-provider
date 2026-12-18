import { expect, it, describe } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import protobuf from "protobufjs"
import { PDF_READ_GUIDANCE, ensureExecutable, parsePdfOutput, pdfArguments, pdfReadDefinition, pdfReaderInstalled, readPdfPages } from "../src/native-pdf.js"
import { buildExecClientMessages, OPENCODE_2_TOOL_DIALECT, parseExecServerMessage } from "../src/protocol/tools.js"
import { mediaEvidence, observeMediaWire } from "../src/native-evidence.js"
import { nativeSamples } from "./native-samples.js"

// Independent google.protobuf.Struct map-entry wire: key #1, Value #2, string #3.
const entry = (key: string, value: string) => protobuf.Writer.create().uint32(10).string(key)
  .uint32(18).fork().uint32(26).string(value).ldelim().finish()

describe("Grok Build PDF read", () => {
  it.skipIf(process.platform === "win32")("restores execute bits that a Windows-packed tarball dropped", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-pdf-mode-"))
    try {
      const file = path.join(root, "cursor-pdf-reader")
      fs.writeFileSync(file, "")
      fs.chmodSync(file, 0o644)
      ensureExecutable(file)
      expect(fs.statSync(file).mode & 0o777).toBe(0o755)
      ensureExecutable(path.join(root, "missing"))
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("leaves Windows readers alone", () => {
    expect(() => ensureExecutable(path.join(os.tmpdir(), "missing-reader.exe"), "win32")).not.toThrow()
  })
  it("advertises the page options without mutating or extending the executing host's arguments", () => {
    const original = { description: "Read", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }
    const model = pdfReadDefinition(original)
    expect(model.input).toMatchObject({ required: ["path"], properties: { pages: { type: "string" }, format: { enum: ["image", "text"] } } })
    expect(Object.keys(original.input.properties)).toEqual(["path"])
    expect(PDF_READ_GUIDANCE).toContain("ReadFile first")
    const call = parseExecServerMessage({ id: 41, mcp_args: { provider_identifier: "opencode", tool_name: "read",
      args: [entry("path", "document.pdf"), entry("pages", "2"), entry("format", "image")] } }, OPENCODE_2_TOOL_DIALECT)
    expect(call?.toolName).toBe("read")
    expect(call?.args).toEqual({ path: "document.pdf" })
    expect(call?.resultMetadata).toEqual({ path: "document.pdf", pdfPages: "2", pdfFormat: "image" })
    expect(call?.resultField).toBe("mcp_result")
  })

  it("accepts only safe page selectors, valid images, and an all-or-nothing budget", () => {
    expect(pdfArguments({})).toEqual(["image"])
    expect(pdfArguments({ format: "text", pages: "1,4-" })).toEqual(["text", "1,4-"])
    for (const args of [{ format: "blob" }, { pages: "" }, { pages: "two" }, { pages: [1] }, { pages: "1".repeat(257) }]) {
      expect(() => pdfArguments(args)).toThrow()
    }
    const page = { page_number: 2, mime_type: "image/jpeg", data: "/9j/2Q==" }
    const reply = (pages: unknown[]) => ({ PdfPageImages: { pages, total_pages: 2, file_size: 100 } })
    expect(() => parsePdfOutput(reply([page]), "image", 100, 3)).toThrow("budget")
    expect(() => parsePdfOutput(reply([page, page]), "image", 100, 128)).toThrow("metadata")
    expect(() => parsePdfOutput(reply([page]), "image", 99, 128)).toThrow("Invalid")
    expect(() => parsePdfOutput(reply([{ ...page, data: "AA==" }]), "image", 100, 128)).toThrow("Invalid")
  })

  it("checks Rust output against original PDF bytes, the scan-only boundary and the actual MCP wire", async () => {
    const { pdf } = nativeSamples("578017", "646209")
    if (!pdfReaderInstalled()) {
      await expect(readPdfPages(pdf, {}, 500_000)).rejects.toThrow("not installed")
      return
    }
    const text = await readPdfPages(pdf, { format: "text" }, 500_000)
    expect(text.output).toContain("578017")
    expect(text.output).not.toContain("646209")
    const rendered = await readPdfPages(pdf, { pages: "2" }, 500_000)
    expect(rendered.images).toHaveLength(1)
    expect(rendered.images[0]?.filename).toBe("page-2.jpg")
    const wire = buildExecClientMessages({ execId: 1, resultField: "mcp_result", toolName: "read",
      output: rendered.output, images: rendered.images })[0]!
    const observed: unknown[] = []
    const collect = (fact: unknown) => { observed.push(fact) }
    mediaEvidence.subscribe(collect)
    try { observeMediaWire("test", "read", wire) } finally { mediaEvidence.unsubscribe(collect) }
    expect(observed).toMatchObject([{ kind: "tool-image", bytes: rendered.bytes, hash: rendered.imageHashes[0] }])
    expect(JSON.stringify(observed)).not.toContain("646209")
    await expect(readPdfPages(pdf, { pages: "4" }, 500_000)).rejects.toThrow("out of range")
    const stopped = new AbortController()
    stopped.abort()
    await expect(readPdfPages(pdf, {}, 500_000, stopped.signal)).rejects.toThrow()
  })
})
