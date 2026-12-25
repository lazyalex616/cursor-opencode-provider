import fs from "node:fs"
import { rename } from "node:fs/promises"

/**
 * Atomic replace-by-rename that survives readers on Windows.
 *
 * POSIX `rename` swaps the name while open readers keep the old inode. Windows
 * (`MoveFileEx`) refuses to replace a name any process still has open and
 * reports EPERM, EACCES or EBUSY until that handle closes. Readers here hold a
 * snapshot only for the read itself, so on win32 retry those codes briefly.
 * Every other platform renames exactly once, as before.
 */
const RETRYABLE_REPLACE_CODES = new Set(["EPERM", "EACCES", "EBUSY"])
/** Async callers may wait out a slow reader: about 1.8 s in total. */
export const REPLACE_RETRY_DELAYS_MS: readonly number[] = [5, 10, 20, 40, 80, 160, 250, 250, 250, 250, 250, 250]
/** Sync callers block the event loop while they wait, so they stop after about 0.25 s. */
export const REPLACE_SYNC_RETRY_DELAYS_MS: readonly number[] = [1, 2, 4, 8, 16, 32, 64, 128]

export type ReplaceFileOptions = {
  platform?: NodeJS.Platform
  delays?: readonly number[]
}

function retryable(error: unknown, platform: NodeJS.Platform): boolean {
  return platform === "win32" && error instanceof Error && "code" in error &&
    RETRYABLE_REPLACE_CODES.has(String(error.code))
}

/** A Windows reader may still hold the file or directory open. */
export function isWindowsSharingError(error: unknown): boolean {
  return retryable(error, process.platform)
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Replace `target` with `source`; on win32, retry while another handle holds `target`. */
export async function replaceFile(source: string, target: string, options: ReplaceFileOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  const delays = options.delays ?? REPLACE_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(source, target)
    } catch (error) {
      if (attempt >= delays.length || !retryable(error, platform)) throw error
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delays[attempt]))
  }
}

/** Synchronous `replaceFile` with a shorter budget, since waiting blocks the event loop. */
export function replaceFileSync(source: string, target: string, options: ReplaceFileOptions = {}): void {
  const platform = options.platform ?? process.platform
  const delays = options.delays ?? REPLACE_SYNC_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(source, target)
    } catch (error) {
      if (attempt >= delays.length || !retryable(error, platform)) throw error
    }
    sleepSync(delays[attempt]!)
  }
}
