/**
 * Copies of an attachment Cursor asked to write but this provider did not
 * save. Cursor tells the model the copy exists at its path, so a later read of
 * that path must not hand back a different, older file of the same name.
 *
 * Each guard is the digest of the normalized path and the attachment's
 * content hash: no path text, no image bytes. That is what survives a restart
 * (`encodeEchoGuards`, the session's conversation snapshot). The attachment's
 * bytes stay in memory only, within one byte budget for every session, so a
 * read the host has authorized can be answered with the attachment itself; a
 * guard whose bytes were let go still holds its path.
 *
 * A guard is never dropped silently. Past the per-session cap the session is
 * marked overflowed, in memory and in its snapshot, and a read of a managed
 * asset it holds no guard for cannot be vouched for.
 */

import { createHash } from "node:crypto"
import path from "node:path"

export type EchoGuard = { hash: string; data?: Uint8Array; mime?: string }

type Guard = EchoGuard & { order: number }

type SessionGuards = {
  /** Insertion order is age order. */
  guards: Map<string, Guard>
  /** Path digest → the content hash a save of this provider confirmed there. */
  confirmed: Map<string, string>
  /** A guard went past the cap: an unguarded managed read cannot be vouched for. */
  overflowed: boolean
}

export const MAX_ECHO_GUARDS_PER_SESSION = 256
/** Attachment bytes kept across every session for answering a guarded read. */
export const MAX_ECHO_GUARD_BYTES = 20 * 1024 * 1024
const MAX_CONFIRMED_PER_SESSION = 256
const MAX_GUARDED_SESSIONS = 256
/** Sessions whose guards were let go to bound memory; each counts as overflowed. */
const MAX_EVICTED_SESSIONS = 4096

/** Insertion order is age order; the oldest session goes first. */
const sessions = new Map<string, SessionGuards>()
const evicted = new Set<string>()
let order = 0

/** Digest of a path as this platform resolves it; Windows paths compare without case. */
export function echoPathDigest(absolutePath: string, platform: NodeJS.Platform = process.platform): string {
  const api = platform === "win32" ? path.win32 : path.posix
  const resolved = api.resolve(absolutePath)
  return createHash("sha256").update(platform === "win32" ? resolved.toLowerCase() : resolved).digest("hex")
}

function sessionState(sessionKey: string): SessionGuards {
  let state = sessions.get(sessionKey)
  if (state) {
    sessions.delete(sessionKey)
  } else {
    // Guards let go earlier may have covered paths this session still names.
    state = { guards: new Map(), confirmed: new Map(), overflowed: evicted.delete(sessionKey) }
  }
  sessions.set(sessionKey, state)
  while (sessions.size > MAX_GUARDED_SESSIONS) {
    const oldest = sessions.keys().next().value!
    const dropped = sessions.get(oldest)!
    sessions.delete(oldest)
    if (dropped.guards.size > 0 || dropped.overflowed) evicted.add(oldest)
  }
  while (evicted.size > MAX_EVICTED_SESSIONS) evicted.delete(evicted.values().next().value!)
  return state
}

function capGuards(state: SessionGuards): void {
  while (state.guards.size > MAX_ECHO_GUARDS_PER_SESSION) {
    state.guards.delete(state.guards.keys().next().value!)
    state.overflowed = true
  }
}

/** Keep the newest attachment bytes, across every session, within the budget. */
function trimBytes(): void {
  const held: Guard[] = []
  for (const state of sessions.values()) {
    for (const guard of state.guards.values()) if (guard.data) held.push(guard)
  }
  held.sort((a, b) => b.order - a.order)
  let bytes = 0
  for (const guard of held) {
    if (bytes + guard.data!.length > MAX_ECHO_GUARD_BYTES) {
      delete guard.data
      delete guard.mime
    } else {
      bytes += guard.data!.length
    }
  }
}

function publicGuard(guard: Guard): EchoGuard {
  return guard.data ? { hash: guard.hash, data: guard.data, mime: guard.mime } : { hash: guard.hash }
}

/** Remember that the copy of `data` meant for `absolutePath` was not saved. */
export function recordUnsavedEcho(sessionKey: string, absolutePath: string, hash: string, data: Uint8Array, mime: string): void {
  const state = sessionState(sessionKey)
  const key = echoPathDigest(absolutePath)
  state.guards.delete(key)
  state.confirmed.delete(key)
  state.guards.set(key, { hash, data, mime, order: ++order })
  capGuards(state)
  trimBytes()
}

export function echoGuardFor(sessionKey: string | undefined, absolutePath: string): EchoGuard | undefined {
  const guard = sessionKey ? sessions.get(sessionKey)?.guards.get(echoPathDigest(absolutePath)) : undefined
  return guard ? publicGuard(guard) : undefined
}

/** Some guard of this session was let go: an unguarded managed read cannot be vouched for. */
export function echoGuardsOverflowed(sessionKey: string | undefined): boolean {
  if (!sessionKey) return false
  return sessions.get(sessionKey)?.overflowed ?? evicted.has(sessionKey)
}

/** A save of this provider confirmed `hash` at `absolutePath` for this session. */
export function echoPathConfirmed(sessionKey: string | undefined, absolutePath: string, hash: string): boolean {
  return !!sessionKey && sessions.get(sessionKey)?.confirmed.get(echoPathDigest(absolutePath)) === hash
}

/**
 * The path now holds the attachment itself (a later save wrote it there). A
 * snapshot taken before this cannot bring the guard back.
 */
export function releaseEchoGuard(sessionKey: string | undefined, absolutePath: string, hash: string): void {
  if (!sessionKey || !hash) return
  const state = sessionState(sessionKey)
  const key = echoPathDigest(absolutePath)
  if (state.guards.get(key)?.hash === hash) state.guards.delete(key)
  state.confirmed.delete(key)
  state.confirmed.set(key, hash)
  while (state.confirmed.size > MAX_CONFIRMED_PER_SESSION) state.confirmed.delete(state.confirmed.keys().next().value!)
}

/**
 * Minimal persisted form: path digests and content hashes only, plus the
 * overflow mark. Without an overflow it keeps the original array form.
 */
export function encodeEchoGuards(sessionKey: string): string | undefined {
  const state = sessions.get(sessionKey)
  const overflowed = echoGuardsOverflowed(sessionKey)
  if (!state?.guards.size && !overflowed) return undefined
  const guards = [...(state?.guards ?? [])].map(([pathDigest, guard]) => [pathDigest, guard.hash])
  return JSON.stringify(overflowed ? { guards, overflowed: true } : guards)
}

const DIGEST = /^[0-9a-f]{64}$/

/**
 * Bring back a snapshot's guards. A guard this process holds for the same
 * path is newer than any snapshot and stays, bytes included; a released
 * guard stays released. Restored guards count as older than live ones.
 */
export function restoreEchoGuards(sessionKey: string, encoded: string | undefined): void {
  if (!encoded) return
  let parsed: unknown
  try {
    parsed = JSON.parse(encoded)
  } catch {
    return
  }
  const list = Array.isArray(parsed) ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { guards?: unknown }).guards)
      ? (parsed as { guards: unknown[] }).guards
      : undefined
  if (!list) return
  const state = sessionState(sessionKey)
  const restored = new Map<string, Guard>()
  for (const item of list) {
    if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "string") continue
    if (!DIGEST.test(item[0]) || !DIGEST.test(item[1])) continue
    if (state.guards.has(item[0]) || state.confirmed.get(item[0]) === item[1]) continue
    restored.delete(item[0])
    restored.set(item[0], { hash: item[1], order: 0 })
  }
  state.guards = new Map([...restored, ...state.guards])
  if (!Array.isArray(parsed) && (parsed as { overflowed?: unknown }).overflowed === true) state.overflowed = true
  capGuards(state)
}

export function forgetEchoGuards(sessionKey: string): void {
  sessions.delete(sessionKey)
  evicted.delete(sessionKey)
}

export function resetEchoGuardsForTests(): void {
  sessions.clear()
  evicted.clear()
  order = 0
}
