// Run after build with Node. Loads the built package by file, as a host loads a
// local build, and checks that it names itself and its own entry, never a
// registry package or the upstream one. No credentials, network or host state.
import "./node-tmpdir.mjs"
import assert from "node:assert/strict"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

delete process.env.CURSOR_OPENCODE2_DEV_ENTRY

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
const entry = pathToFileURL(realpathSync(path.join(root, "dist", "index.js"))).href
const upstream = "cursor-opencode-provider"

assert.equal(manifest.name, "opencode-grokbuild-provider")
assert.equal(manifest.private, undefined)
// The release version is whatever the changelog's newest release heading says.
assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
const released = readFileSync(path.join(root, "CHANGELOG.md"), "utf8").match(/^## \[(\d[^\]]*)\]/m)?.[1]
assert.equal(manifest.version, released, "package.json version must match the newest CHANGELOG release heading")
assert.deepEqual(Object.keys(manifest.exports).sort(), [
  ".", "./plugin/opencode2", "./server", "./errors",
  "./models", "./pricing", "./auth", "./image-save", "./tui", "./rpc", "./gui-experimental",
].sort())
for (const removed of ["./plugin", "./plugin/v2"]) {
  assert.throws(() => import.meta.resolve(`${manifest.name}/${removed.slice(2)}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })
}
assert.equal(manifest.exports["./gui-experimental"], "./quotas/gui/plugin.toml")
assert.equal(manifest.exports["./tui"], "./quotas/tui.tsx")
assert.match(readFileSync(path.join(root, manifest.exports["./gui-experimental"]), "utf8"), /^entry = "init.js"$/m)
for (const file of ["init", "actions", "accounts", "signin", "style", "snapshot"]) {
  assert.ok(readFileSync(path.join(root, "quotas/gui", file + ".js")).length)
}
assert.equal(existsSync(path.join(root, "dist/gui-experimental.cjs")), false)
const gui = path.join(root, "dist/gui-experimental")
assert.deepEqual(readFileSync(path.join(gui, "plugin.toml"), "utf8").match(/^entry = .+$/m)?.[0], 'entry = "init.js"')
assert.ok(readFileSync(path.join(gui, "init.js")).length)
const targets = Object.entries(manifest.exports).flatMap(([subpath, target]) =>
  (typeof target === "string" ? [target] : Object.values(target)).map(file => ({ subpath, file })))
assert.equal(targets.length, 19)
assert.deepEqual(targets.filter(({ file }) => !existsSync(path.join(root, file))), [])
for (const [subpath, target] of Object.entries(manifest.exports)) {
  const specifier = subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`
  if (typeof target === "string") {
    assert.equal(import.meta.resolve(specifier), pathToFileURL(path.join(root, target)).href)
    continue
  }
  assert.equal(import.meta.resolve(specifier), pathToFileURL(path.join(root, target.import)).href)
  assert.equal(target.types, target.import.replace(/\.js$/, ".d.ts"))
}
const panel = await import("opencode-grokbuild-provider/rpc")
assert.equal(panel.default.id, "quota")
for (const method of ["view", "refresh", "accounts", "select", "edit", "signIn", "remove"]) {
  assert.ok(panel.default.methods[method], method)
}
const rpc = await import("../dist/opencode2/usage-rpc.js")
assert.equal(rpc.default, rpc.cursorUsageRpc)
assert.equal(rpc.cursorUsageRpc.id, "cursor.usage")
assert.ok(rpc.cursorUsageRpc.methods.get)
assert.ok(rpc.cursorUsageRpc.methods.setEnabled)
assert.ok(rpc.cursorUsageRpc.events.changed)

const { PACKAGE_NAME, sharedStateKey } = await import("../dist/package-identity.js")
const { CURSOR_AISDK_PACKAGE, resolveAiSdkPackageSpec } = await import("../dist/opencode2/catalog.js")
const { isCursorPackage } = await import("../dist/plugin-core.js")
const server = await import(pathToFileURL(path.join(root, manifest.exports["./server"].import)).href)
const direct = await import("opencode-grokbuild-provider/plugin/opencode2")
const factory = await import("opencode-grokbuild-provider")
assert.equal(direct.default, server.default)
assert.equal(factory.default, server.default)
assert.equal(typeof factory.createCursor, "function")
assert.deepEqual(Object.keys(factory).sort(), ["createCursor", "default"])

assert.equal(PACKAGE_NAME, manifest.name)
assert.equal(sharedStateKey("probe.v1"), Symbol.for("opencode-grokbuild-provider.probe.v1"))

// The built catalog publishes this build's own entry, whatever its env says about the old registry switch.
assert.equal(CURSOR_AISDK_PACKAGE, `aisdk:${entry}`)
const catalogUrl = pathToFileURL(path.join(root, "dist", "opencode2", "catalog.js")).href
assert.equal(resolveAiSdkPackageSpec(catalogUrl, { CURSOR_OPENCODE2_USE_LOCAL_DIST: "0" }), `aisdk:${entry}`)

assert.equal(isCursorPackage(CURSOR_AISDK_PACKAGE, "custom"), true)
assert.equal(isCursorPackage(pathToFileURL(path.join(root, "dist", "index.js")).href, "custom"), true)
for (const spec of [upstream, `aisdk:${upstream}`, `aisdk:${upstream}@latest`, `file:///x/${upstream}/dist/index.js`, `${PACKAGE_NAME}-fork`]) {
  assert.equal(isCursorPackage(spec, "custom"), false, spec)
}

assert.equal(server.default.id, "cursor.provider")
assert.equal(typeof server.default.setup, "function")
assert.equal(server.default.server, undefined)

console.log(JSON.stringify({ package: PACKAGE_NAME, version: manifest.version, exports: Object.keys(manifest.exports).length, exportFiles: targets.length, aisdk: CURSOR_AISDK_PACKAGE }))
