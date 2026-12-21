import { gunzipSync, gzip, gzipSync } from "node:zlib"

export const FLAG_GZIP = 0x01
export const FLAG_END_STREAM = 0x02

export type Frame = {
  flags: number
  payload: Uint8Array
}

export function encodeFrame(flags: number, payload: Uint8Array): Uint8Array {
  return frameBytes(flags, flags & FLAG_GZIP ? gzipSync(payload) : payload)
}

/** A gzip frame compressed on zlib's thread pool, off the event loop, as Cursor CLI does. */
export function encodeGzipFrame(payload: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    gzip(payload, (error, data) => error ? reject(error) : resolve(frameBytes(FLAG_GZIP, data)))
  })
}

function frameBytes(flags: number, data: Uint8Array): Uint8Array {
  const len = data.length
  const header = new Uint8Array(5)
  header[0] = flags
  header[1] = (len >> 24) & 0xff
  header[2] = (len >> 16) & 0xff
  header[3] = (len >> 8) & 0xff
  header[4] = len & 0xff
  const out = new Uint8Array(5 + len)
  out.set(header, 0)
  out.set(data, 5)
  return out
}

// Allow a full media response with room for protocol metadata. A wire cap
// alone cannot bound the size of a compressed checkpoint or tool result.
export const MAX_FRAME_BYTES = 64 * 1024 * 1024

export class FrameSizeError extends Error {
  constructor(limit: number) {
    super(`Cursor Run frame exceeds the ${limit}-byte limit`)
    this.name = "FrameSizeError"
  }
}

export function decodeFramePayload(frame: Frame, limit = MAX_FRAME_BYTES): Uint8Array {
  if (frame.payload.byteLength > limit) throw new FrameSizeError(limit)
  if (!(frame.flags & FLAG_GZIP)) return frame.payload
  try {
    const decoded = gunzipSync(frame.payload, { maxOutputLength: limit })
    if (decoded.byteLength > limit) throw new FrameSizeError(limit)
    return decoded
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new FrameSizeError(limit)
    throw error
  }
}

/** Copy once into the destination. Even one-byte fragments retain only one
 * header and one bounded payload, never a list of backing buffers. */
export class FrameAssembler {
  private header = new Uint8Array(5)
  private headerUsed = 0
  private body: Uint8Array | undefined
  private received = 0

  push(chunk: Uint8Array): Frame[] {
    return Array.from(this.consume(chunk))
  }

  /** Yield incrementally so a burst of tiny frames is subject to queue limits
   * before a frame object has been allocated for every header in the chunk. */
  *consume(chunk: Uint8Array): Generator<Frame, void, void> {
    let offset = 0
    while (offset < chunk.length) {
      if (!this.body) {
        const count = Math.min(5 - this.headerUsed, chunk.length - offset)
        this.header.set(chunk.subarray(offset, offset + count), this.headerUsed)
        this.headerUsed += count
        offset += count
        if (this.headerUsed < 5) return
        const length = new DataView(this.header.buffer).getUint32(1)
        if (length > MAX_FRAME_BYTES) throw new FrameSizeError(MAX_FRAME_BYTES)
        if (length && offset === chunk.length) return
        this.body = new Uint8Array(length)
      }
      const count = Math.min(this.body.length - this.received, chunk.length - offset)
      this.body.set(chunk.subarray(offset, offset + count), this.received)
      this.received += count
      offset += count
      if (this.received < this.body.length) return
      const frame = { flags: this.header[0], payload: this.body }
      this.headerUsed = this.received = 0
      this.body = undefined
      yield frame
    }
  }

  /** Bytes received but not yet part of a complete frame. */
  get pendingBytes(): number {
    return this.headerUsed + this.received
  }
}

export function* streamFrames(buffer: Uint8Array): Generator<Frame, void, void> {
  let offset = 0
  while (offset + 5 <= buffer.length) {
    const flags = buffer[offset]
    const len =
      ((buffer[offset + 1] << 24) |
        (buffer[offset + 2] << 16) |
        (buffer[offset + 3] << 8) |
        buffer[offset + 4]) >>> 0
    const start = offset + 5
    if (start + len > buffer.length) break
    yield { flags, payload: buffer.subarray(start, start + len) }
    offset = start + len
  }
}
