import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { executeCursorImageSave, IMAGE_PERMISSION_DENIED_PREFIX } from "../src/image-save.js"
import * as staging from "../src/image-staging.js"
import { imageSaveOutcome } from "../src/write-receipts.js"

const {
  MAX_IMAGE_SAVE_RECEIPTS,
  clearPendingCursorImages,
  finishCursorImageSave,
  recordCursorImageSaveReceipt,
  stageCursorImage,
  takeCursorImageSaveReceipt,
  takePendingCursorImage,
} = staging
// Added with strict receipt capacity; read through the namespace so this file loads against older trees too.
const releaseCursorImageSaveReceipt = (id: string) =>
  (staging as unknown as { releaseCursorImageSaveReceipt: (id: string) => void }).releaseCursorImageSaveReceipt(id)

const PNG_A = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1)
const PNG_B = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2)

const dirs: string[] = []
let dir = ""

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-image-receipts-"))
  dirs.push(dir)
})

afterEach(() => {
  clearPendingCursorImages()
  for (const entry of dirs.splice(0)) fs.rmSync(entry, { recursive: true, force: true })
})

const context = (sessionID: string | undefined, ask: () => Promise<void> = async () => {}) => ({
  worktree: dir, directory: dir, sessionID, ask,
})

async function saveFor(sessionId: string, name: string, data = PNG_A): Promise<string> {
  const id = stageCursorImage({ path: path.join(dir, name), projectDir: dir, mime: "image/png", data, sessionId })
  await executeCursorImageSave({ image_id: id }, context(sessionId))
  return id
}

describe("save receipts", () => {
  it("go only to the session that saved: never to another, nor to a caller that names none", () => {
    recordCursorImageSaveReceipt({ id: "owned", path: "/a.png", bytes: 1, sessionId: "ses_a", savedAt: Date.now() })
    expect(takeCursorImageSaveReceipt("owned", undefined)).toBeUndefined()
    expect(takeCursorImageSaveReceipt("owned", "ses_b")).toBeUndefined()
    expect(takeCursorImageSaveReceipt("owned", "ses_a")).toMatchObject({ path: "/a.png" })

    recordCursorImageSaveReceipt({ id: "unowned", path: "/b.png", bytes: 1, savedAt: Date.now() })
    expect(takeCursorImageSaveReceipt("unowned", "ses_a")).toBeUndefined()
    expect(takeCursorImageSaveReceipt("unowned", undefined)).toMatchObject({ path: "/b.png" })
  })

  it("keep an unread receipt while other sessions save, refusing their next save before it writes", async () => {
    const first = await saveFor("ses_a", "first.png")
    for (let i = 1; i < MAX_IMAGE_SAVE_RECEIPTS; i++) await saveFor("ses_b", `other-${i}.png`)
    const id = stageCursorImage({ path: path.join(dir, "overflow.png"), projectDir: dir, mime: "image/png", data: PNG_B, sessionId: "ses_b" })
    await expect(executeCursorImageSave({ image_id: id }, context("ses_b"))).rejects.toThrow("receipt")
    expect(fs.existsSync(path.join(dir, "overflow.png"))).toBe(false)
    expect(takeCursorImageSaveReceipt(first, "ses_a")).toMatchObject({ path: path.join(dir, "first.png"), bytes: PNG_A.length })
  })

  it("free their capacity once released, including the reservation of a save still running", async () => {
    const read = await saveFor("ses_a", "released.png")
    releaseCursorImageSaveReceipt(read)
    expect(takeCursorImageSaveReceipt(read, "ses_a")).toBeUndefined()

    const running = stageCursorImage({ path: path.join(dir, "running.png"), projectDir: dir, mime: "image/png", data: PNG_B, sessionId: "ses_a" })
    expect(takePendingCursorImage(running)).toBeDefined()
    releaseCursorImageSaveReceipt(running)
    recordCursorImageSaveReceipt({ id: running, path: path.join(dir, "running.png"), bytes: 9, sessionId: "ses_a", savedAt: Date.now() })
    finishCursorImageSave(running)
    expect(takeCursorImageSaveReceipt(running, "ses_a")).toBeUndefined()
    for (let i = 0; i < MAX_IMAGE_SAVE_RECEIPTS; i++) await saveFor("ses_b", `after-${i}.png`)
  })
})

describe("a save's outcome", () => {
  const withReceipt = () => {
    const id = `receipt-${Math.random()}`
    recordCursorImageSaveReceipt({ id, path: "/saved.png", bytes: 9, sessionId: "ses_a", savedAt: Date.now() })
    return id
  }

  it.each([
    ["a permission refusal", { refusal: "permission_denied" as const }, "denied"],
    ["a denial in the error", { error: `${IMAGE_PERMISSION_DENIED_PREFIX} revoked` }, "denied"],
    ["an interruption", { interrupted: true }, "failed"],
    ["a host error", { error: "tool execution aborted" }, "failed"],
  ] as const)("is never a success after %s, and spends the receipt", (_name, result, kind) => {
    const imageId = withReceipt()
    expect(imageSaveOutcome({ imageId, sessionId: "ses_a", ...result }).kind).toBe(kind)
    expect(takeCursorImageSaveReceipt(imageId, "ses_a")).toBeUndefined()
  })

  it("is a success only with this session's receipt", () => {
    const imageId = withReceipt()
    expect(imageSaveOutcome({ imageId, sessionId: undefined }).kind).toBe("failed")
    expect(imageSaveOutcome({ imageId, sessionId: "ses_a" })).toMatchObject({ kind: "saved", receipt: { path: "/saved.png" } })
  })
})

describe("a failed write", () => {
  it("removes only the file it created, never one another writer put at the name meanwhile", async () => {
    const target = path.join(dir, "cvs.png")
    const theirs = path.join(dir, "theirs.png")
    fs.writeFileSync(theirs, PNG_B)
    const id = stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data: PNG_A, sessionId: "ses_a" })
    const { writeFileSync, closeSync } = fs
    ;(fs as { writeFileSync: unknown }).writeFileSync = (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === "number") throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" })
      return (writeFileSync as (...args: unknown[]) => void)(file, ...rest)
    }
    ;(fs as { closeSync: unknown }).closeSync = (fd: number) => {
      closeSync(fd)
      // Another writer replaces the name between the failed write and its cleanup.
      fs.renameSync(theirs, target)
    }
    try {
      await expect(executeCursorImageSave({ image_id: id }, context("ses_a"))).rejects.toThrow("no space left on device")
    } finally {
      ;(fs as { writeFileSync: unknown }).writeFileSync = writeFileSync
      ;(fs as { closeSync: unknown }).closeSync = closeSync
    }
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_B))
    expect(takeCursorImageSaveReceipt(id, "ses_a")).toBeUndefined()
  })

  it("reports a failed close as a failed save and leaves no partial file", async () => {
    const target = path.join(dir, "cvs.png")
    const id = stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data: PNG_A, sessionId: "ses_a" })
    const { closeSync } = fs
    let failed = false
    ;(fs as { closeSync: unknown }).closeSync = (fd: number) => {
      closeSync(fd)
      if (!failed) {
        failed = true
        throw Object.assign(new Error("input/output error"), { code: "EIO" })
      }
    }
    try {
      await expect(executeCursorImageSave({ image_id: id }, context("ses_a"))).rejects.toThrow("input/output error")
    } finally {
      ;(fs as { closeSync: unknown }).closeSync = closeSync
    }
    expect(fs.existsSync(target)).toBe(false)
    expect(takeCursorImageSaveReceipt(id, "ses_a")).toBeUndefined()
  })
})

describe("re-authorizing the name a save moves to", () => {
  it.each(["approved", "denied"] as const)(
    "writes only where the second permission was %s for, after another writer took the first name",
    async (second) => {
      const target = path.join(dir, "cvs.png")
      const asked: string[] = []
      const id = stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data: PNG_A, sessionId: "ses_a" })
      const save = executeCursorImageSave({ image_id: id }, context("ses_a", async () => {
        asked.push(asked.length === 0 ? "first" : "second")
        if (asked.length === 1) fs.writeFileSync(target, PNG_B)
        else if (second === "denied") throw new Error("rejected by the user")
      }))
      if (second === "denied") {
        await expect(save).rejects.toThrow(IMAGE_PERMISSION_DENIED_PREFIX)
        expect(takeCursorImageSaveReceipt(id, "ses_a")).toBeUndefined()
        expect(fs.readdirSync(dir)).toEqual(["cvs.png"])
      } else {
        const result = await save
        const receipt = takeCursorImageSaveReceipt(id, "ses_a")!
        expect(receipt.path).not.toBe(target)
        expect(path.dirname(receipt.path)).toBe(dir)
        expect(result.output).toBe(`Saved image to ${receipt.path} (${PNG_A.length} bytes).`)
        expect(fs.readFileSync(receipt.path)).toEqual(Buffer.from(PNG_A))
      }
      expect(asked).toEqual(["first", "second"])
      expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_B))
    },
  )
})
