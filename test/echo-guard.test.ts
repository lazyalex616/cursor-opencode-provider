import { afterEach, describe, expect, it } from "bun:test"
import path from "node:path"
import * as echo from "../src/echo-guard.js"

const {
  MAX_ECHO_GUARD_BYTES,
  MAX_ECHO_GUARDS_PER_SESSION,
  echoGuardFor,
  echoPathDigest,
  encodeEchoGuards,
  recordUnsavedEcho,
  releaseEchoGuard,
  resetEchoGuardsForTests,
  restoreEchoGuards,
} = echo
// Added with the overflow rule; read through the namespace so this file loads against older trees too.
const overflowed = (session: string): boolean =>
  (echo as unknown as { echoGuardsOverflowed: (session: string) => boolean }).echoGuardsOverflowed(session)
const confirmed = (session: string, file: string, hash: string): boolean =>
  (echo as unknown as { echoPathConfirmed: (session: string, file: string, hash: string) => boolean })
    .echoPathConfirmed(session, file, hash)

const OLD = "a".repeat(64)
const NEW = "b".repeat(64)
const asset = (name: string) => path.resolve("/cache/project/assets", name)
const bytes = (size: number, fill = 1) => new Uint8Array(size).fill(fill)

afterEach(() => resetEchoGuardsForTests())

describe("echo guards", () => {
  it("are never replaced by an older snapshot, which keeps the newer guard's bytes too", () => {
    restoreEchoGuards("ses", JSON.stringify([[echoPathDigest(asset("cvs.png")), OLD]]))
    const before = encodeEchoGuards("ses")
    recordUnsavedEcho("ses", asset("cvs.png"), NEW, bytes(4), "image/png")
    restoreEchoGuards("ses", before)
    expect(echoGuardFor("ses", asset("cvs.png"))).toMatchObject({ hash: NEW, data: bytes(4), mime: "image/png" })
  })

  it("do not come back from an older snapshot once released", () => {
    recordUnsavedEcho("ses", asset("cvs.png"), OLD, bytes(4), "image/png")
    const before = encodeEchoGuards("ses")
    releaseEchoGuard("ses", asset("cvs.png"), OLD)
    restoreEchoGuards("ses", before)
    expect(echoGuardFor("ses", asset("cvs.png"))).toBeUndefined()
    // A new unsaved copy at the same path is guarded again.
    recordUnsavedEcho("ses", asset("cvs.png"), NEW, bytes(4), "image/png")
    expect(echoGuardFor("ses", asset("cvs.png"))).toMatchObject({ hash: NEW })
  })

  it("keep restored guards older than live ones when the cap is reached", () => {
    const restored = Array.from({ length: MAX_ECHO_GUARDS_PER_SESSION }, (_, i) => [echoPathDigest(asset(`old-${i}.png`)), OLD])
    recordUnsavedEcho("ses", asset("live.png"), NEW, bytes(4), "image/png")
    restoreEchoGuards("ses", JSON.stringify(restored))
    expect(echoGuardFor("ses", asset("live.png"))).toMatchObject({ hash: NEW, data: bytes(4) })
    expect(echoGuardFor("ses", asset("old-0.png"))).toBeUndefined()
    expect(overflowed("ses")).toBe(true)
  })

  it("never let one path past the cap silently leave the first unprotected", () => {
    for (let i = 0; i <= MAX_ECHO_GUARDS_PER_SESSION; i++) {
      recordUnsavedEcho("ses", asset(`shot-${i}.png`), OLD, bytes(1), "image/png")
    }
    expect(echoGuardFor("ses", asset(`shot-${MAX_ECHO_GUARDS_PER_SESSION}.png`))).toMatchObject({ hash: OLD })
    expect(echoGuardFor("ses", asset("shot-0.png")) !== undefined || overflowed("ses")).toBe(true)
    expect(overflowed("ses")).toBe(true)
    expect(overflowed("other")).toBe(false)
  })

  it("carry the overflow through a restart", () => {
    for (let i = 0; i <= MAX_ECHO_GUARDS_PER_SESSION; i++) {
      recordUnsavedEcho("ses", asset(`shot-${i}.png`), OLD, bytes(1), "image/png")
    }
    const snapshot = encodeEchoGuards("ses")
    resetEchoGuardsForTests()
    restoreEchoGuards("ses", snapshot)
    expect(overflowed("ses")).toBe(true)
    expect(echoGuardFor("ses", asset(`shot-${MAX_ECHO_GUARDS_PER_SESSION}.png`))).toMatchObject({ hash: OLD })
    expect(echoGuardFor("ses", asset(`shot-${MAX_ECHO_GUARDS_PER_SESSION}.png`))?.data).toBeUndefined()
  })

  it("still read a snapshot written before the overflow rule", () => {
    restoreEchoGuards("ses", JSON.stringify([[echoPathDigest(asset("cvs.png")), OLD], ["bad", OLD], 7]))
    expect(echoGuardFor("ses", asset("cvs.png"))).toEqual({ hash: OLD })
    expect(overflowed("ses")).toBe(false)
  })

  it("hold attachment bytes within one budget for every session, and a guard whose bytes went still holds its path", () => {
    recordUnsavedEcho("first", asset("a.png"), OLD, bytes(MAX_ECHO_GUARD_BYTES / 2 + 1, 1), "image/png")
    recordUnsavedEcho("second", asset("b.png"), NEW, bytes(MAX_ECHO_GUARD_BYTES / 2 + 1, 2), "image/png")
    expect(echoGuardFor("first", asset("a.png"))).toEqual({ hash: OLD })
    expect(echoGuardFor("second", asset("b.png"))?.data?.length).toBe(MAX_ECHO_GUARD_BYTES / 2 + 1)
  })

  it("remember which file a save confirmed at a path, for reads they cannot otherwise vouch for", () => {
    releaseEchoGuard("ses", asset("fox.png"), NEW)
    expect(confirmed("ses", asset("fox.png"), NEW)).toBe(true)
    expect(confirmed("ses", asset("fox.png"), OLD)).toBe(false)
    expect(confirmed("other", asset("fox.png"), NEW)).toBe(false)
    recordUnsavedEcho("ses", asset("fox.png"), OLD, bytes(1), "image/png")
    expect(confirmed("ses", asset("fox.png"), NEW)).toBe(false)
  })
})
