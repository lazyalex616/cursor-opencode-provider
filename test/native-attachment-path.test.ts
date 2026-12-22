import { nativeRunMedia, recordNativeReceipt, uploadKey } from "../src/native-output.js"
import { describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { opencodeProjectDir } from "../src/context/paths.js"
import { USER_ATTACHMENTS } from "../src/attachment-limits.js"
import { imageContentHash } from "../src/image-bytes.js"
import { executeCursorImageSave, type ImageSaveToolContext } from "../src/image-save.js"
import { stageCursorImage, takeCursorImageSaveReceipt, imageSaveReceiptCount, pendingCursorImageCount } from "../src/image-staging.js"
import { executeImagePath } from "../src/opencode2/image-path.js"
import type { PluginContext, ToolExecutionContext } from "../src/opencode2/types.js"
import { withTempHostCache } from "./host-cache.js"
import { nativeSamples } from "./native-samples.js"

const image = nativeSamples("123456", "908675").png
const file = { name: "../../../arbitrary.svg", mime: "image/png", data: image.toString("base64"), source: { type: "inline" } }

function fixture(cache: string) {
  // Canonical path: Windows runners expose TEMP as an 8.3 short name (RUNNER~1), which
  // realpath expands, and a source file must sit inside the same spelling of the workspace.
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(cache, "workspace-")))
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

describe("aliased cache roots", () => {
  it("authorizes the real target before first use and returns the original cache spelling", () =>
    withTempHostCache(async cache => {
      const { save, permissions } = fixture(cache)
      const alias = path.join(cache, "alias")
      const actual = fs.mkdtempSync(path.join(cache, "real-"))
      fs.symlinkSync(actual, alias, process.platform === "win32" ? "junction" : "dir")
      const projectDir = path.join(alias, "new-project")
      const target = path.join(projectDir, "assets", "first.png")
      const id = stageCursorImage({ sessionId: "one", path: target, projectDir, mime: "image/png", data: image, inputPath: true })
      const saved = await executeCursorImageSave({ image_id: id }, save)
      expect(takeCursorImageSaveReceipt(id, "one")?.path).toBe(target)
      expect(saved.title).toBe(target)
      expect(permissions).toEqual(["external_directory", "edit"])
      expect(fs.readFileSync(path.join(actual, "new-project", "assets", "first.png"))).toEqual(image)
    }))

  it("matches only the actual saved PDF to its authorized upload name", () =>
    withTempHostCache(async cache => {
      const alias = path.join(cache, "alias")
      const actual = fs.mkdtempSync(path.join(cache, "real-"))
      fs.symlinkSync(actual, alias, process.platform === "win32" ? "junction" : "dir")
      const target = path.join(alias, "a.pdf")
      fs.writeFileSync(target, "pdf")
      const media = nativeRunMedia({ pdf: true, video: false, generatedVideo: false }, undefined, undefined)
      const upload = { hash: "hash", saved: false }
      media.uploads.set(uploadKey(target), upload)
      const meta = { path: target, imageHash: upload.hash }
      recordNativeReceipt(media, meta, path.join(actual, "b.pdf"))
      expect(upload.saved).toBe(false)
      recordNativeReceipt(media, meta, fs.realpathSync(target))
      expect(upload.saved).toBe(true)
    }))
})

describe("on-demand user image path", () => {
  it("uses the same mixed attachment order across queued user messages and never borrows an older batch", () =>
    withTempHostCache(async cache => {
      const { run, messages } = fixture(cache)
      const first = nativeSamples("111111", "111111").png
      const third = nativeSamples("333333", "333333").png
      messages.splice(0, 1, { id: "old", type: "user", files: [file, file, file, file] },
        { type: "assistant", id: "old-answer" },
        { id: "user", type: "user", files: [file], metadata: { [USER_ATTACHMENTS]: {
          session: "one", message: "user", sources: [
            { mime: "image/png", size: first.length, before: 0, base64: first.toString("base64") },
          ],
        } } },
        { id: "queued", type: "user", files: [{ ...file, data: third.toString("base64") }] })
      for (const [index, expected] of [first, image, third].entries()) {
        expect(fs.readFileSync((await run({ index: index + 1 })).title)).toEqual(expected)
      }
      await expect(run({ index: 4 })).rejects.toThrow("No eligible image")
    }))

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
    const source = path.join(directory, "input.png")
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
