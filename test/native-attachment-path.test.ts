import { describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { opencodeProjectDir } from "../src/context/paths.js"
import { imageContentHash } from "../src/image-bytes.js"
import type { ImageSaveToolContext } from "../src/image-save.js"
import { imageSaveReceiptCount, pendingCursorImageCount } from "../src/image-staging.js"
import { executeImagePath } from "../src/opencode2/image-path.js"
import type { PluginContext, ToolExecutionContext } from "../src/opencode2/types.js"
import { withTempHostCache } from "./host-cache.js"
import { nativeSamples } from "./native-samples.js"

const image = nativeSamples("123456", "908675").png
const file = { name: "../../../arbitrary.svg", mime: "image/png", data: image.toString("base64"), source: { type: "inline" } }

function fixture(cache: string) {
  const directory = fs.mkdtempSync(path.join(cache, "workspace-"))
  const dir = path.join(opencodeProjectDir(directory), "assets")
  const controller = new AbortController()
  const context: ToolExecutionContext = { sessionID: "one", messageID: "caller", agent: "build", id: "call",
    signal: controller.signal, progress: async () => {} }
  const messages: unknown[] = [
    { id: "user", type: "user", files: [file] },
    { id: context.messageID, type: "assistant" },
    { id: "later", type: "user", files: [{ ...file, data: "invalid" }] },
  ]
  const host: Pick<PluginContext, "session"> = { session: {
    hook: async () => ({ dispose: async () => {} }),
    get: async () => ({ id: "one", model: { providerID: "cursor", id: "selected" }, location: { directory } }),
    context: async () => messages,
  } }
  const permissions: string[] = []
  const save: ImageSaveToolContext = { sessionID: context.sessionID, worktree: directory, directory, signal: controller.signal,
    ask: async request => { permissions.push(request.permission) } }
  const run = (input: unknown = { index: 1 }) => executeImagePath(input, host, context, save)
  return { directory, dir, run, save, controller, permissions, context, messages, host }
}

describe("on-demand user image path", () => {
  it("binds the request to the preceding user batch and reuses a verified copy", () => withTempHostCache(async cache => {
    const { dir, run, permissions } = fixture(cache)
    expect(fs.existsSync(dir)).toBe(false)
    const first = await run()
    const second = await run()
    expect(first.title).toBe(path.join(dir, `input-${imageContentHash(image).slice(0, 20)}.png`))
    expect(first.title).toBe(second.title)
    expect(fs.readFileSync(first.title)).toEqual(image)
    expect(fs.readdirSync(dir)).toHaveLength(1)
    expect(permissions).toEqual(["external_directory", "edit", "external_directory", "edit"])
    expect(imageSaveReceiptCount()).toBe(0)
    expect(pendingCursorImageCount()).toBe(0)
  }))

  it("reuses an authorized original, never a later replacement or stale cache file", () => withTempHostCache(async cache => {
    const { directory, dir, run, permissions, messages } = fixture(cache)
    // The source must be the file's canonical path: a Windows 8.3 short name (RUNNER~1)
    // resolves elsewhere and is rightly refused as a possible link, falling back to a copy.
    const source = path.join(fs.realpathSync.native(directory), "input.png")
    fs.writeFileSync(source, image)
    messages[0] = { type: "user", files: [{ ...file, source: { type: "uri", uri: pathToFileURL(source).href } }] }
    expect((await run()).title).toBe(source)
    expect(permissions).toEqual(["read"])
    expect(fs.existsSync(dir)).toBe(false)
    fs.writeFileSync(source, "changed file")
    const changed = await run()
    expect(fs.readFileSync(changed.title)).toEqual(image)
    expect(fs.readFileSync(source, "utf8")).toBe("changed file")
    fs.writeFileSync(changed.title, "collision")
    const other = await run()
    expect(other.title).not.toBe(changed.title)
    expect(fs.readFileSync(other.title)).toEqual(image)
    expect(fs.readFileSync(changed.title, "utf8")).toBe("collision")
  }))

  it("cannot accept a path, another session, a tool image or an unverified caller", () => withTempHostCache(async cache => {
    const { run, messages, save, permissions, dir, context, host } = fixture(cache)
    for (const input of [{ index: 0 }, { index: 2 }, { index: 1, path: "other" }, { data: "ABC" }]) {
      await expect(run(input)).rejects.toThrow()
    }
    await expect(executeImagePath({ index: 1 }, fixture(cache).host, { ...context, sessionID: "other" }, save)).rejects.toThrow()
    await expect(executeImagePath({ index: 1 }, host, { ...context, messageID: "missing" }, save)).rejects.toThrow()
    await expect(executeImagePath({ index: 1 }, host, { ...context, agent: "plan" }, save)).rejects.toThrow()
    messages[0] = { type: "assistant", files: [file] }
    await expect(run()).rejects.toThrow()
    expect(permissions).toHaveLength(0)
    expect(fs.existsSync(dir)).toBe(false)
  }))

  it.each(["external_directory", "edit", "cancel"])("fails closed for %s", mode => withTempHostCache(async cache => {
    const { run, controller, save, dir } = fixture(cache)
    save.ask = async ({ permission }) => {
      if (permission === mode) throw new Error("denied")
      if (permission === "edit" && mode === "cancel") controller.abort()
    }
    await expect(run()).rejects.toThrow()
    expect(fs.existsSync(dir)).toBe(false)
    expect(pendingCursorImageCount()).toBe(0)
    expect(imageSaveReceiptCount()).toBe(0)
  }))
})
