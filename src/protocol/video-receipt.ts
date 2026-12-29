import { imageContentHash } from "../image-bytes.js"
import type { NativeVideo } from "../native-media.js"
import { isBlobIdHash } from "./blob-store.js"
import { injectionEcho } from "./injection-echo.js"
import { readAllFieldsStrict } from "./struct.js"

const fields = (data: Uint8Array | undefined) => data && readAllFieldsStrict(data)
function bytes(data: Uint8Array | undefined, id: number) {
  const matches = fields(data)?.filter(p => p.fn === id)
  return matches?.length === 1 ? matches[0]?.bytes : undefined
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

/** A checkpoint can end with steers, notes or other clips attached by this
 * Run. Verify the contents of each intervening turn before accepting a clip. */
export function videoReceipt(checkpoint: Uint8Array | undefined, messageId: string,
  expected: readonly string[], resolve: (id: Uint8Array) => Uint8Array | undefined,
  followups?: ReadonlyMap<string, string>, attached?: ReadonlyMap<string, string>): boolean {
  if (!messageId || !expected.length) return false
  // The KV channel can use the content itself as an ID. A missing binary
  // digest is a missing blob, even when the digest looks like wire data.
  const lookup = (id?: Uint8Array) => id?.length ? resolve(id) ?? (isBlobIdHash(id) ? undefined : id) : undefined
  const matches = (user: Uint8Array, hashes: readonly string[]) => {
    const clips = fields(bytes(user, 3))?.filter(p => p.fn === 23) ?? []
    return clips.length === hashes.length && clips.every((clip, i) => {
      const parts = fields(clip.bytes)
      if (!parts || parts.some(p => p.fn === 12 && p.varint !== 0n)) return false
      // SelectedVideo.data_or_blob_id also includes signed_url (#11) and
      // prompt_upload_ref (#13). A second case supersedes the first.
      const refs = parts.filter(p => [1, 8, 9, 11, 13].includes(p.fn))
      const ref = refs[0]
      if (refs.length !== 1 || !ref?.bytes) return false
      let data: Uint8Array | undefined
      if (ref.fn === 8) data = ref.bytes
      if (ref.fn === 1) data = lookup(ref.bytes)
      if (ref.fn === 9) {
        const id = bytes(ref.bytes, 1)
        if (!id?.length) return false
        const stored = resolve(id)
        const payloads = fields(ref.bytes)?.filter(p => p.fn === 2)
        if (!payloads || payloads.length > 1 || (payloads.length && !payloads[0]?.bytes)) return false
        const inline = payloads[0]?.bytes
        if (stored && inline && !Buffer.from(stored).equals(inline)) return false
        data = inline ?? stored
      }
      return !!data && imageContentHash(data) === hashes[i]
    })
  }
  const seen = new Set<string>()
  const turns = fields(checkpoint)?.filter(p => p.fn === 8) ?? []
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = fields(lookup(turns[i]?.bytes))?.filter(p => p.fn === 1 || p.fn === 2)
    if (turn?.length !== 1 || turn[0]?.fn !== 1) return false
    const agent = fields(turn[0].bytes)
    const users = agent?.filter(p => p.fn === 1)
    if (!agent || users?.length !== 1) return false
    const user = lookup(users[0]?.bytes)
    const message = bytes(user, 2)
    if (!user || !message?.length) return false
    const ids = agent.filter(p => p.fn === 10)
    if (ids.length > 1 || ids.some(p => !p.bytes || !Buffer.from(p.bytes).equals(message))) return false
    const id = Buffer.from(message).toString()
    if (seen.has(id)) return false
    if (id === messageId) return matches(user, expected)
    seen.add(id)
    const clip = attached?.get(id)
    if (clip) {
      if (!matches(user, [clip])) return false
    } else {
      const hash = followups?.get(id)
      const echo = hash && injectionEcho(fields(user))
      if (!echo || imageContentHash(echo.text) !== hash) return false
    }
  }
  return false
}
