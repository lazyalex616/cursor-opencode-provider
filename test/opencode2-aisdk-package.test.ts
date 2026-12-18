import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveAiSdkPackageSpec } from "../src/opencode2/catalog.js"
import { PACKAGE_NAME } from "../src/package-identity.js"

/** The repository's own manifest, so the fixtures follow its declared entry. */
const repoRoot = path.join(import.meta.dir, "..")
const repoManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as Record<string, unknown>

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aisdk-spec-"))
  roots.push(root)
  return root
}

type Layout = { root: string; module: string; entry: string }

/** A package as `bun run build` leaves it: manifest, `dist/index.js`, and the module resolving the spec. */
function builtPackage(root: string, manifest: unknown = repoManifest): Layout {
  fs.mkdirSync(path.join(root, "dist", "opencode2"), { recursive: true })
  fs.writeFileSync(path.join(root, "package.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest))
  fs.writeFileSync(path.join(root, "dist", "index.js"), "export function createCursor() {}\n")
  fs.writeFileSync(path.join(root, "dist", "opencode2", "catalog.js"), "")
  return { root, module: path.join(root, "dist", "opencode2", "catalog.js"), entry: path.join(root, "dist", "index.js") }
}

/** Symlink a directory; a junction keeps this working without privileges on Windows. */
function linkDirectory(target: string, link: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(target, link, "junction")
}

const url = (file: string) => pathToFileURL(file).href
const localSpec = (entry: string) => `aisdk:${pathToFileURL(fs.realpathSync(entry)).href}`
/** What an unverified layout publishes: a file beside the catalog module that no build writes. */
const unverifiedSpec = (module: string) =>
  `aisdk:${pathToFileURL(path.join(path.dirname(module), `${PACKAGE_NAME}-unverified-entry.js`)).href}`

describe("resolveAiSdkPackageSpec", () => {
  it("publishes a built checkout's own dist/index.js, whatever the checkout directory is called", () => {
    for (const name of ["cursor opencode provider", "local-checkout", PACKAGE_NAME]) {
      const built = builtPackage(path.join(scratch(), "local build", name))
      const spec = resolveAiSdkPackageSpec(url(built.module), {})
      expect(spec, name).toBe(localSpec(built.entry))
      // The host strips `aisdk:` and imports this URL; it must name the entry itself.
      expect(fileURLToPath(spec.slice("aisdk:".length))).toBe(fs.realpathSync(built.entry))
    }
    expect(resolveAiSdkPackageSpec(url(builtPackage(path.join(scratch(), "a b")).module), {})).toContain("%20")
  })

  it("publishes the real entry of a checkout reached through a symlink", () => {
    const base = scratch()
    const built = builtPackage(path.join(base, "real checkout"))
    linkDirectory(built.root, path.join(base, "linked checkout"))
    const viaLink = path.join(base, "linked checkout", "dist", "opencode2", "catalog.js")
    expect(resolveAiSdkPackageSpec(url(viaLink), {})).toBe(localSpec(built.entry))

    linkDirectory(built.root, path.join(base, "app", "node_modules", PACKAGE_NAME))
    const viaNodeModules = path.join(base, "app", "node_modules", PACKAGE_NAME, "dist", "opencode2", "catalog.js")
    expect(resolveAiSdkPackageSpec(url(viaNodeModules), {})).toBe(localSpec(built.entry))
  })

  it("publishes an installed copy's own entry, never the package name the host would fetch from npm", () => {
    const base = scratch()
    // A host cache install from a local directory or tarball.
    const installed = builtPackage(path.join(base, "cache", "npm", `${PACKAGE_NAME}@file`, "a1", "node_modules", PACKAGE_NAME))
    expect(resolveAiSdkPackageSpec(url(installed.module), {})).toBe(localSpec(installed.entry))

    // A store layout: the package's real path stays under node_modules behind its link.
    const store = builtPackage(path.join(base, "project", "node_modules", ".pnpm", `${PACKAGE_NAME}@${repoManifest.version}`, "node_modules", PACKAGE_NAME))
    const linked = path.join(base, "project", "node_modules", PACKAGE_NAME)
    linkDirectory(store.root, linked)
    expect(resolveAiSdkPackageSpec(url(store.module), {})).toBe(localSpec(store.entry))
    expect(resolveAiSdkPackageSpec(url(path.join(linked, "dist", "opencode2", "catalog.js")), {})).toBe(localSpec(store.entry))
  })

  it("fails closed for a source run, even next to a build", () => {
    const built = builtPackage(path.join(scratch(), "checkout"))
    const source = path.join(built.root, "src", "opencode2", "catalog.ts")
    fs.mkdirSync(path.dirname(source), { recursive: true })
    fs.writeFileSync(source, "")
    expect(resolveAiSdkPackageSpec(url(source), {})).toBe(unverifiedSpec(source))

    // This test run loads the module from `src/`.
    const own = path.join(repoRoot, "src", "opencode2", "catalog.ts")
    expect(resolveAiSdkPackageSpec(url(own), {})).toBe(unverifiedSpec(own))
    expect(resolveAiSdkPackageSpec(undefined, {})).toBe(unverifiedSpec(own))
  })

  it("requires the catalog and its root entry to belong to the same build", () => {
    const base = scratch()
    const built = builtPackage(path.join(base, "checkout"))
    fs.writeFileSync(path.join(built.root, "dist", "opencode2", "package.json"), JSON.stringify({ name: "another-package" }))
    expect(resolveAiSdkPackageSpec(url(built.module), {})).toBe(unverifiedSpec(built.module))

    const source = builtPackage(path.join(base, "source checkout"), { name: PACKAGE_NAME, main: "./src/index.js" })
    fs.renameSync(path.join(source.root, "dist"), path.join(source.root, "src"))
    const module = path.join(source.root, "src", "opencode2", "catalog.js")
    expect(resolveAiSdkPackageSpec(url(module), {})).toBe(unverifiedSpec(module))
  })

  it.skipIf(process.platform === "win32")("refuses a dist entry symlink into another checkout", () => {
    const base = scratch()
    const plugin = builtPackage(path.join(base, "plugin checkout"))
    const other = builtPackage(path.join(base, "other checkout"))
    fs.unlinkSync(plugin.entry)
    fs.symlinkSync(other.entry, plugin.entry)
    expect(resolveAiSdkPackageSpec(url(plugin.module), {})).toBe(unverifiedSpec(plugin.module))
  })

  it("accepts the root entry however the manifest declares it", () => {
    const declarations: unknown[] = [
      { name: PACKAGE_NAME, exports: "./dist/index.js" },
      { name: PACKAGE_NAME, exports: { import: "./dist/index.js" } },
      { name: PACKAGE_NAME, exports: { ".": "./dist/index.js", "./server": "./dist/plugin-opencode2.js" } },
      { name: PACKAGE_NAME, exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } } },
      { name: PACKAGE_NAME, main: "dist/index.js" },
    ]
    for (const manifest of declarations) {
      const built = builtPackage(path.join(scratch(), "checkout"), manifest)
      expect(resolveAiSdkPackageSpec(url(built.module), {}), JSON.stringify(manifest)).toBe(localSpec(built.entry))
    }
  })

  it("fails closed for missing or unverified local entries, the upstream package's manifest included", () => {
    const failsClosed = (module: string) => expect(resolveAiSdkPackageSpec(url(module), {})).toBe(unverifiedSpec(module))

    const missing = builtPackage(path.join(scratch(), "missing entry"))
    fs.rmSync(missing.entry)
    failsClosed(missing.module)

    const directory = builtPackage(path.join(scratch(), "entry directory"))
    fs.rmSync(directory.entry)
    fs.mkdirSync(directory.entry)
    failsClosed(directory.module)

    const noManifest = builtPackage(path.join(scratch(), "no manifest"))
    fs.rmSync(path.join(noManifest.root, "package.json"))
    failsClosed(noManifest.module)

    const unverified: unknown[] = [
      "{ not json",
      { ...repoManifest, name: "another-package" },
      { ...repoManifest, name: "cursor-opencode-provider" },
      { ...repoManifest, name: `${PACKAGE_NAME}-fork` },
      { name: PACKAGE_NAME, exports: { ".": "./lib/index.js" } },
      // A defined `exports` replaces `main`, so this one exports no root entry.
      { name: PACKAGE_NAME, main: "./dist/index.js", exports: { "./server": "./dist/plugin-opencode2.js" } },
      { name: PACKAGE_NAME, exports: { ".": { require: "./dist/index.js" } } },
      { name: PACKAGE_NAME, exports: { ".": { default: "./lib/index.js", import: "./dist/index.js" } } },
      { name: PACKAGE_NAME, exports: { ".": { bun: "./lib/index.js", import: "./dist/index.js" } } },
      { name: PACKAGE_NAME, exports: { ".": { import: "./dist/index.js" }, default: "./dist/index.js" } },
      { name: PACKAGE_NAME },
    ]
    for (const manifest of unverified) {
      const built = builtPackage(path.join(scratch(), "unverified"), manifest)
      fs.mkdirSync(path.join(built.root, "lib"))
      fs.writeFileSync(path.join(built.root, "lib", "index.js"), "")
      expect(resolveAiSdkPackageSpec(url(built.module), {}), JSON.stringify(manifest)).toBe(unverifiedSpec(built.module))
    }

    for (const moduleUrl of ["https://example.com/dist/opencode2/catalog.js", "not a url", ""]) {
      expect(resolveAiSdkPackageSpec(moduleUrl, {}), moduleUrl).toBe(`aisdk:file:///${PACKAGE_NAME}-unverified-entry.js`)
    }
  })

  it("never publishes a package name: CURSOR_OPENCODE2_USE_LOCAL_DIST=0 is not read", () => {
    const built = builtPackage(path.join(scratch(), "checkout"))
    for (const value of ["0", " 0 ", "1", ""]) {
      expect(resolveAiSdkPackageSpec(url(built.module), { CURSOR_OPENCODE2_USE_LOCAL_DIST: value })).toBe(localSpec(built.entry))
    }
    const source = url(path.join(repoRoot, "src", "opencode2", "catalog.ts"))
    for (const spec of [
      resolveAiSdkPackageSpec(url(built.module), {}),
      resolveAiSdkPackageSpec(source, { CURSOR_OPENCODE2_USE_LOCAL_DIST: "0" }),
      resolveAiSdkPackageSpec("not a url", {}),
    ]) expect(spec).toStartWith("aisdk:file:")
  })

  it("lets CURSOR_OPENCODE2_DEV_ENTRY override every layout", () => {
    const base = scratch()
    const devEntry = path.join(base, "dev build", "dist", "index.js")
    const expected = `aisdk:${pathToFileURL(devEntry).href}`
    const built = builtPackage(path.join(base, "checkout"))
    const installed = builtPackage(path.join(base, "cache", "node_modules", PACKAGE_NAME))
    for (const module of [built.module, installed.module, path.join(repoRoot, "src", "opencode2", "catalog.ts")]) {
      expect(resolveAiSdkPackageSpec(url(module), { CURSOR_OPENCODE2_DEV_ENTRY: devEntry })).toBe(expected)
    }
  })
})
