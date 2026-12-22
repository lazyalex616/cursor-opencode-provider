import { afterEach, describe, expect, it, spyOn } from "bun:test"
import fs from "node:fs"
import * as fsPromises from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { replaceFile, replaceFileSync, REPLACE_RETRY_DELAYS_MS, REPLACE_SYNC_RETRY_DELAYS_MS } from "../src/fs-replace.js"

const roots: string[] = []
const busy = () => Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function root(): string {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-fs-replace-"))
  roots.push(value)
  return value
}

describe("replace-by-rename", () => {
  it("keeps the retry budgets bounded", () => {
    expect(REPLACE_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)).toBeLessThan(2000)
    expect(REPLACE_SYNC_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)).toBeLessThan(300)
  })

  it("retries a Windows refusal until the target is released", async () => {
    let calls = 0
    const rename = spyOn(fsPromises, "rename").mockImplementation(async () => {
      if (++calls < 3) throw busy()
    })
    try {
      await replaceFile("from", "to", { platform: "win32", delays: [1, 1, 1] })
      expect(calls).toBe(3)
    } finally {
      rename.mockRestore()
    }
    let syncCalls = 0
    const renameSync = spyOn(fs, "renameSync").mockImplementation(() => {
      if (++syncCalls < 3) throw busy()
    })
    try {
      replaceFileSync("from", "to", { platform: "win32", delays: [1, 1, 1] })
      expect(syncCalls).toBe(3)
    } finally {
      renameSync.mockRestore()
    }
  })

  it("gives up with the original error once the Windows budget is spent", async () => {
    const rename = spyOn(fsPromises, "rename").mockImplementation(async () => { throw busy() })
    try {
      await expect(replaceFile("from", "to", { platform: "win32", delays: [1, 1] })).rejects.toMatchObject({ code: "EPERM" })
      expect(rename).toHaveBeenCalledTimes(3)
    } finally {
      rename.mockRestore()
    }
    const renameSync = spyOn(fs, "renameSync").mockImplementation(() => { throw busy() })
    try {
      expect(() => replaceFileSync("from", "to", { platform: "win32", delays: [1, 1] })).toThrow("EPERM")
      expect(renameSync).toHaveBeenCalledTimes(3)
    } finally {
      renameSync.mockRestore()
    }
  })

  it("renames exactly once on POSIX and never retries other Windows errors", async () => {
    for (const [platform, code] of [["linux", "EPERM"], ["darwin", "EBUSY"], ["win32", "ENOENT"]] as const) {
      const error = Object.assign(new Error(code), { code })
      const rename = spyOn(fsPromises, "rename").mockImplementation(async () => { throw error })
      try {
        await expect(replaceFile("from", "to", { platform, delays: [1, 1] })).rejects.toBe(error)
        expect(rename).toHaveBeenCalledTimes(1)
      } finally {
        rename.mockRestore()
      }
      const renameSync = spyOn(fs, "renameSync").mockImplementation(() => { throw error })
      try {
        expect(() => replaceFileSync("from", "to", { platform, delays: [1, 1] })).toThrow(error)
        expect(renameSync).toHaveBeenCalledTimes(1)
      } finally {
        renameSync.mockRestore()
      }
    }
  })

  it("replaces a file another handle has open once that handle closes", async () => {
    const directory = root()
    const target = path.join(directory, "snapshot")
    const source = path.join(directory, "snapshot.tmp")
    fs.writeFileSync(target, "older")
    fs.writeFileSync(source, "newer")
    const reader = await fsPromises.open(target, "r")
    const released = new Promise<void>((resolve) => setTimeout(() => void reader.close().then(resolve), 50))
    try {
      await replaceFile(source, target)
    } finally {
      await released
    }
    expect(fs.readFileSync(target, "utf8")).toBe("newer")
    expect(fs.existsSync(source)).toBe(false)
  })
})
