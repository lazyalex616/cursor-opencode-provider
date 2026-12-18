import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { PACKAGE_NAME } from "../src/package-identity.js"

const ROOT = path.resolve(import.meta.dir, "..")
const GUIDES = ["README.md", ...readdirSync(path.join(ROOT, "docs")).filter(name => name.endsWith(".md")).map(name => `docs/${name}`)]

/** Entries of every documented `"plugins"` list, and every provider `"npm"`. */
function documentedEntries(text: string): string[] {
  const lists = [...text.matchAll(/"plugins?":\s*\[([^\]]*)\]/g)]
    .flatMap(list => [...list[1]!.matchAll(/"([^"]*)"/g)].map(entry => entry[1]!))
  const npm = [...text.matchAll(/"npm":\s*"([^"]*)"/g)].map(entry => entry[1]!)
  return [...lists, ...npm]
}

const UPSTREAM = "cursor-opencode-provider"
/** A spec that installs the upstream package from npm, in any form. */
const upstreamSpec = (entry: string) => entry === UPSTREAM || entry.startsWith(`${UPSTREAM}@`) || entry.startsWith(`${UPSTREAM}/`)
/** A subpath spec of this package, which npm misreads as a GitHub shorthand (#282). */
const subpathSpec = (entry: string) => entry.startsWith(`${PACKAGE_NAME}/`)

describe("plugin install", () => {
  test("no guide installs the upstream package, or a subpath spec of this one", () => {
    const entries = GUIDES.flatMap(file =>
      documentedEntries(readFileSync(path.join(ROOT, file), "utf8")).map(entry => ({ file, entry })))
    expect(entries.filter(item => upstreamSpec(item.entry) || subpathSpec(item.entry))).toEqual([])
    expect(entries.filter(item => item.file === "docs/opencode-2.md").map(item => item.entry)).not.toEqual([])
  })

  test("./server resolves to the 2.x plugin", async () => {
    const { exports, name } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
    expect(name).toBe(PACKAGE_NAME)
    expect(exports["./server"]).toEqual(exports["./plugin/opencode2"])
    expect(exports["./server"].import).toBe("./dist/plugin-opencode2.js")
    const plugin = (await import("../src/plugin-opencode2.js")).default
    expect(plugin.id).toBe("cursor.provider")
    expect(plugin.setup).toBeFunction()
  })
})
