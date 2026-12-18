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

export function decodeFramePayload(frame: Frame): Uint8Array {
  return frame.flags & FLAG_GZIP ? gunzipSync(frame.payload) : frame.payload
}

/**
 * Assembles Connect frames from transport chunks. Chunks are queued as they
 * arrive; a frame's bytes are copied once, when the whole frame is present,
 * so a large message split into many chunks costs linear copying.
 */
export class FrameAssembler {
  private chunks: Uint8Array[] = []
  private head = 0
  private buffered = 0
  private need: { flags: number; length: number } | undefined

  /** Frames completed by this chunk, in arrival order. */
  push(chunk: Uint8Array): Frame[] {
    if (chunk.length) {
      this.chunks.push(chunk)
      this.buffered += chunk.length
    }
    const frames: Frame[] = []
    while (true) {
      if (!this.need) {
        if (this.buffered < 5) break
        const header = this.take(5)
        const length = ((header[1] << 24) | (header[2] << 16) | (header[3] << 8) | header[4]) >>> 0
        this.need = { flags: header[0], length }
      }
      if (this.buffered < this.need.length) break
      frames.push({ flags: this.need.flags, payload: this.take(this.need.length) })
      this.need = undefined
    }
    return frames
  }

  /** Bytes received but not yet part of a complete frame. */
  get pendingBytes(): number {
    return this.buffered + (this.need ? 5 : 0)
  }

  private take(length: number): Uint8Array {
    const first = this.chunks[0]
    if (first && first.length - this.head >= length) {
      const out = first.subarray(this.head, this.head + length)
      this.head += length
      this.buffered -= length
      if (this.head === first.length) { this.chunks.shift(); this.head = 0 }
      return out
    }
    const out = new Uint8Array(length)
    let offset = 0
    while (offset < length) {
      const chunk = this.chunks[0]!
      const count = Math.min(length - offset, chunk.length - this.head)
      out.set(chunk.subarray(this.head, this.head + count), offset)
      offset += count
      this.head += count
      if (this.head === chunk.length) { this.chunks.shift(); this.head = 0 }
    }
    this.buffered -= length
    return out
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
