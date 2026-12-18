import { describe, expect, it } from "bun:test"
import path from "node:path"
import { insideCheckout, recordSource, stripCopiedCoverage } from "../scripts/strip-copied-coverage.js"

const root = path.resolve(import.meta.dir, "..")
const record = (source: string) => `TN:\nSF:${source}\nDA:1,1\nend_of_record\n`

describe("strip-copied-coverage", () => {
  it("keeps checkout sources and drops every temporary copy, whatever its directory name", () => {
    const copies = [
      path.join(root, "..", "tmp", "cursor-any-new-graph-abc", "src", "index.ts"),
      "/tmp/cursor-host-notes-run-x/src/session.ts",
      // A drive path is only absolute (and only appears in lcov) on Windows.
      ...(process.platform === "win32" ? ["C:\\Users\\me\\AppData\\Local\\Temp\\cursor-image-graph-1\\src\\image-input.ts"] : []),
      path.join(root, "node_modules", "pkg", "index.js"),
    ]
    const kept = ["src/index.ts", "src\\session.ts", path.join(root, "src", "usage-feed.ts")]
    const lcov = [...copies, ...kept].map(record).join("")
    const { text, dropped } = stripCopiedCoverage(lcov, root)
    expect(dropped).toBe(copies.length)
    const sources = text.split("end_of_record\n").map(entry => recordSource(entry, root)).filter(Boolean) as string[]
    expect(sources).toHaveLength(kept.length)
    expect(sources.every(source => insideCheckout(source, root))).toBe(true)
  })
})
