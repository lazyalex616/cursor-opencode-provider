/**
 * How this local package identifies itself to its hosts and to other copies
 * of itself in one process. Host behavior this cannot observe offline (OpenCode
 * 2.x keeping the first of two plugins with one id, the 1.x loaders) is stated
 * where a test relies on it.
 */
import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { cursorUsageRpc } from "../src/opencode2/usage-rpc.js"
import { PACKAGE_NAME, sharedStateKey } from "../src/package-identity.js"
import { isCursorPackage, ownEntryUrls } from "../src/plugin-core.js"
import plugin from "../src/plugin-opencode2.js"
import pluginV2 from "../src/plugin-v2.js"
import { processShared } from "../src/process-shared.js"
import { CURSOR_PROVIDER_ID } from "../src/shared.js"
import { withTempHostCache } from "./host-cache.js"

const ROOT = path.resolve(import.meta.dir, "..")
const UPSTREAM = "cursor-opencode-provider"
const SECOND_LOCATION = "location-b"
const globals = globalThis as unknown as Record<symbol, unknown>

describe("the aisdk packages this provider claims", () => {
  const own = new Set(["file:///checkout/dist/index.js"])

  it("claims the cursor provider id, this package's exact name, and this build's own entry", () => {
    expect(isCursorPackage("anything", CURSOR_PROVIDER_ID, own)).toBe(true)
    for (const pkg of [
      PACKAGE_NAME, `aisdk:${PACKAGE_NAME}`, `${PACKAGE_NAME}@0.10.0`, `${PACKAGE_NAME}@0.10.1`, `aisdk:${PACKAGE_NAME}@latest`,
      "file:///checkout/dist/index.js", "aisdk:file:///checkout/dist/index.js",
    ]) expect(isCursorPackage(pkg, "custom", own), pkg).toBe(true)
  })

  it("does not claim the upstream package, forks, or paths that merely contain the name", () => {
    for (const pkg of [
      UPSTREAM, `aisdk:${UPSTREAM}`, `file:///x/${UPSTREAM}/dist/index.js`,
      `${PACKAGE_NAME}-fork`, `my-${PACKAGE_NAME}`, `@someone/${PACKAGE_NAME}`, `${PACKAGE_NAME}/plugin`,
      `${PACKAGE_NAME}@1.0.0/x`, `${PACKAGE_NAME}@`, `file:///other/${PACKAGE_NAME}/dist/index.js`,
      "file:///checkout/dist/index.js.bak", "",
    ]) expect(isCursorPackage(pkg, "custom", own), pkg).toBe(false)
  })

  it("knows its entry as OpenCode 1.x classic config names it and as the 2.x catalog publishes it", () => {
    const urls = ownEntryUrls(pathToFileURL(path.join(ROOT, "dist", "plugin-core.js")).href, "aisdk:file:///published/dist/index.js")
    expect(urls.has(pathToFileURL(path.join(ROOT, "dist", "index.js")).href)).toBe(true)
    expect(urls.has("file:///published/dist/index.js")).toBe(true)
    // `plugin.ts` publishes `new URL("./index.js", import.meta.url)` as the 1.x provider `npm`;
    // `plugin-core.ts` sits beside it, so the default set holds that URL too.
    expect(isCursorPackage(new URL("../src/index.js", import.meta.url).href, "custom")).toBe(true)
  })
})

describe("process-wide state", () => {
  const probes = ["identity-probe.v1", "identity-copies.v1"]
  afterEach(() => {
    for (const name of probes) {
      delete globals[sharedStateKey(name)]
      delete globals[Symbol.for(`${UPSTREAM}.${name}`)]
    }
  })

  it("is keyed by this package, so an upstream copy in the same process keeps its own", () => {
    expect(sharedStateKey("x.v1")).toBe(Symbol.for(`${PACKAGE_NAME}.x.v1`))
    globals[Symbol.for(`${UPSTREAM}.identity-probe.v1`)] = { owner: UPSTREAM }
    expect(processShared("identity-probe.v1", () => ({ owner: PACKAGE_NAME }))).toEqual({ owner: PACKAGE_NAME })
    expect(globals[Symbol.for(`${UPSTREAM}.identity-probe.v1`)]).toEqual({ owner: UPSTREAM })
  })

  it("is one object for every copy of this package's modules: Locations, reloads, the host's SDK import", async () => {
    const copy = await import(`../src/process-shared.ts?copy=${SECOND_LOCATION}`) as typeof import("../src/process-shared.js")
    expect(copy.processShared).not.toBe(processShared)
    const state = processShared("identity-copies.v1", () => ({}))
    expect(copy.processShared("identity-copies.v1", () => ({}))).toBe(state)
  })

  it("uses no other package's keys anywhere in the source", () => {
    const offenders: string[] = []
    const walk = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) walk(file)
        else if (file.endsWith(".ts") && path.basename(file) !== "package-identity.ts") {
          for (const match of fs.readFileSync(file, "utf8").matchAll(/Symbol\.for\(\s*(["'`])([^"'`]*)\1/g)) {
            if (!match[2]!.startsWith("opencode.host.")) offenders.push(`${path.relative(ROOT, file)}: ${match[2]}`)
          }
        }
      }
    }
    walk(path.join(ROOT, "src"))
    expect(offenders).toEqual([])
  })
})

describe("plugin identity", () => {
  it("keeps the ids users and hosts already know", () => {
    // OpenCode 2.x activates only the first plugin with an id and rejects a
    // second one before its setup (Duplicate plugin ID), so this package and
    // the upstream one, which also uses `cursor.provider`, never both run in one Location.
    expect(plugin.id).toBe("cursor.provider")
    expect(pluginV2.id).toBe("cursor.provider")
    expect(CURSOR_PROVIDER_ID).toBe("cursor")
    expect(cursorUsageRpc.id).toBe("cursor.usage")
  })

  it("starts no account work when a module is only imported, all a host does with a rejected duplicate", async () => {
    const usage = sharedStateKey("usage-limits.v1")
    const usageBefore = globals[usage]
    const renewals = processShared("auth-renewal.session-states.v1", () => new Map<string, unknown>())
    const renewalsBefore = renewals.size
    for (const entry of ["plugin-opencode2.ts", "plugin.ts", "plugin-v2.ts", "index.ts"]) {
      // A fresh module copy each; test/preload.ts refuses any network access.
      await import(`../src/${entry}?import-only=${Date.now()}`)
    }
    expect(globals[usage]).toBe(usageBefore)
    expect(renewals.size).toBe(renewalsBefore)
  })
})

/** The 2.x host domains `setup` registers with, recording what it registered. */
function hostContext(directory: string) {
  const registered: string[] = []
  const disposed: string[] = []
  const registration = (label: string) => {
    registered.push(label)
    return { dispose: async () => void disposed.push(label) }
  }
  const hooks = (domain: string) => ({ hook: async (name: string) => registration(`${domain}.${name}`) })
  const transforms = (domain: string) => ({
    transform: async () => registration(`${domain}.transform`),
    reload: async () => {},
  })
  const ctx: any = {
    app: { name: "opencode", version: "2.0", channel: "latest" },
    location: { directory },
    options: {},
    aisdk: hooks("aisdk"),
    event: { subscribe: () => undefined },
    integration: { ...transforms("integration"), connection: { active: async () => undefined, resolve: async () => undefined } },
    model: { list: async () => ({ data: [] }) },
    session: {
      ...hooks("session"),
      get: async () => { throw new Error("no session") },
      switchAgent: async () => {}, synthetic: async () => ({}), prompt: async () => ({}),
    },
    websearch: transforms("websearch"),
    mcp: transforms("mcp"),
    shell: hooks("shell"),
    provider: transforms("provider"),
    tool: { ...hooks("tool"), ...transforms("tool") },
  }
  return { ctx, registered, disposed }
}

describe("several activations of this package in one process", () => {
  it("lets each Location's module copy register the provider, with no process-wide singleton refusing the next", () => withTempHostCache(async () => {
    const copy = (await import(`../src/plugin-opencode2.ts?copy=${SECOND_LOCATION}`)).default as typeof plugin
    expect(copy).not.toBe(plugin)
    const first = hostContext("/project-a")
    const second = hostContext("/project-b")
    const cleanups = [await plugin.setup(first.ctx), await copy.setup(second.ctx)]
    try {
      for (const location of [first, second]) {
        expect(location.registered).toEqual(expect.arrayContaining(["aisdk.sdk", "aisdk.language", "provider.transform", "integration.transform"]))
      }
      expect(second.registered).toEqual(first.registered)
      // Closing one Location, or the activation a reload replaces, leaves the other registered.
      await cleanups[0]!()
      expect(first.disposed).toEqual(expect.arrayContaining(first.registered))
      expect(second.disposed).toEqual([])
    } finally {
      for (const cleanup of cleanups) await cleanup?.()
    }
  }))
})
