import { imageContentHash } from "../image-bytes.js"
import type { NativeVideo } from "../native-media.js"
import { readAllFieldsStrict } from "./struct.js"

const fields = (data: Uint8Array | undefined) => data && readAllFieldsStrict(data)
function bytes(data: Uint8Array | undefined, id: number) {
  return fields(data)?.find(p => p.fn === id)?.bytes
}

/** Verify the encoded AgentClientMessage, before compression. Keep only
 * digests during this Run. A receipt must preserve order and multiplicity. */
export function encodedVideoHashes(request: Uint8Array, expected: readonly NativeVideo[]): string[] {
  let current: Uint8Array | undefined = request
  for (const id of [1, 2, 1, 1, 3]) current = bytes(current, id)
  const clips = fields(current)?.filter(p => p.fn === 23) ?? []
  if (clips.length !== expected.length) return []
  const hashes: string[] = []
  for (const [i, clip] of clips.entries()) {
    const parts = fields(clip.bytes)
    const data = parts?.find(p => p.fn === 8)?.bytes
    const fps = parts?.find(p => p.fn === 4)?.fixed32
    const file = expected[i]!
    if (!data || !Buffer.from(data.buffer, data.byteOffset, data.byteLength).equals(file.data)
      || (fps ? Buffer.from(fps).readFloatLE() : undefined) !==
        (file.fps === undefined ? undefined : Math.fround(file.fps))) return []
    hashes.push(imageContentHash(data))
  }
  return hashes
}

/** Check the clips of the returned checkpoint's top-level turn whose user
 * message is `messageId`. It must be the most recent turn, except for later
 * messages that `mayFollow` accepts: an attachment sent mid-run is a turn of its
 * own. A matching byte string elsewhere in the blob store proves nothing. */
export function videoReceipt(checkpoint: Uint8Array | undefined, messageId: string,
  expected: readonly string[], resolve: (id: Uint8Array) => Uint8Array | undefined,
  mayFollow: (messageId: string) => boolean = () => false): boolean {
  if (!messageId) return false
  const lookup = (id?: Uint8Array) => id?.length ? resolve(id) : undefined
  let user: Uint8Array | undefined
  for (const turn of (fields(checkpoint)?.filter(p => p.fn === 8) ?? []).reverse()) {
    const message = lookup(bytes(bytes(lookup(turn.bytes), 1), 1))
    const id = bytes(message, 2)
    const text = id ? Buffer.from(id).toString() : ""
    if (text === messageId) { user = message; break }
    if (!mayFollow(text)) return false
  }
  if (!user) return false
  const clips = fields(bytes(user, 3))?.filter(p => p.fn === 23) ?? []
  return expected.length > 0 && clips.length === expected.length && clips.every((clip, i) => {
    const parts = fields(clip.bytes)
    if (!parts || parts.some(p => p.fn === 12 && p.varint !== 0n)) return false
    const ref = parts.find(p => p.fn === 1 || p.fn === 8 || p.fn === 9)
    if (!ref) return false
    const data = ref.fn === 8 ? ref.bytes : lookup(ref.fn === 1 ? ref.bytes : bytes(ref.bytes, 1))
    return !!data && imageContentHash(data) === expected[i]
  })
}
