import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { PACKAGE_NAME } from "../src/package-identity.js"

const ROOT = path.resolve(import.meta.dir, "..")
const GUIDES = ["README.md", ...readdirSync(path.join(ROOT, "docs")).filter(name => name.endsWith(".md")).map(name => `docs/${name}`)]
const NAMES = [PACKAGE_NAME, "cursor-opencode-provider"]

/** Entries of every documented `"plugin"` (1.x) or `"plugins"` list, and every provider `"npm"`. */
function documentedEntries(text: string): string[] {
  const lists = [...text.matchAll(/"plugins?":\s*\[([^\]]*)\]/g)]
    .flatMap(list => [...list[1]!.matchAll(/"([^"]*)"/g)].map(entry => entry[1]!))
  const npm = [...text.matchAll(/"npm":\s*"([^"]*)"/g)].map(entry => entry[1]!)
  return [...lists, ...npm]
}

/** A spec a host hands to npm: the package name, a version or tag, or a subpath npm misreads (#282). */
const registrySpec = (entry: string) => NAMES.some(name => entry === name || entry.startsWith(`${name}@`) || entry.startsWith(`${name}/`))

// This branch builds from source: a host given its package name would
// install whatever npm holds under it. Guides load a local build instead.
describe("plugin install", () => {
  test("no guide installs this package, or the upstream one, from npm", () => {
    const entries = GUIDES.flatMap(file =>
      documentedEntries(readFileSync(path.join(ROOT, file), "utf8")).map(entry => ({ file, entry })))
    expect(entries.filter(item => registrySpec(item.entry))).toEqual([])
    for (const file of ["README.md", "docs/opencode-1.md", "docs/opencode-2.md"]) {
      expect(entries.filter(item => item.file === file).map(item => item.entry), file).not.toEqual([])
    }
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
