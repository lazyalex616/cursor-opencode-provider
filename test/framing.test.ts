import { describe, it, expect } from "bun:test"
import { encodeFrame, decodeFramePayload, FrameAssembler, FrameSizeError, streamFrames, FLAG_GZIP } from "../src/protocol/framing.js"

describe("FrameAssembler", () => {
  it("rejects a split oversized length as soon as the header is complete", () => {
    const assembler = new FrameAssembler()
    assembler.push(Uint8Array.of(0, 4, 0))
    expect(() => assembler.push(Uint8Array.of(0, 1))).toThrow(FrameSizeError)
  })

  it("keeps only the received bytes of a fragmented frame independent of the source", () => {
    const assembler = new FrameAssembler()
    const first = Uint8Array.of(0, 0, 0, 0, 3, 42)
    assembler.push(first)
    first.fill(0)
    expect(assembler.pendingBytes).toBe(6)
    expect(assembler.push(Uint8Array.of(3, 4))).toEqual([{ flags: 0, payload: Uint8Array.of(42, 3, 4) }])
  })

  const wire = () => {
    const a = encodeFrame(0, Uint8Array.from([1, 2, 3]))
    const b = encodeFrame(2, new Uint8Array(0))
    const c = encodeFrame(0, Uint8Array.from({ length: 40 }, (_, i) => i))
    const bytes = new Uint8Array(a.length + b.length + c.length)
    bytes.set(a, 0); bytes.set(b, a.length); bytes.set(c, a.length + b.length)
    return bytes
  }

  it("yields the same frames, in order, for every split of the stream", () => {
    const bytes = wire()
    const expected = Array.from(streamFrames(bytes)).map((frame) => [frame.flags, [...frame.payload]])
    for (let first = 0; first <= bytes.length; first++) {
      for (let second = first; second <= bytes.length; second++) {
        const assembler = new FrameAssembler()
        const got = [bytes.subarray(0, first), bytes.subarray(first, second), bytes.subarray(second)]
          .flatMap((chunk) => assembler.push(chunk))
        expect(got.map((frame) => [frame.flags, [...frame.payload]])).toEqual(expected)
        expect(assembler.pendingBytes).toBe(0)
      }
    }
  })

  it("keeps a partial next header and copies a large message only once", () => {
    const payload = new Uint8Array(1 << 20).fill(7)
    const bytes = new Uint8Array([...encodeFrame(0, payload), 0, 0])
    const assembler = new FrameAssembler()
    const frames = []
    const set = Uint8Array.prototype.set
    let copied = 0
    Uint8Array.prototype.set = function (this: Uint8Array, source: ArrayLike<number>, offset?: number) {
      copied += source.length
      return set.call(this, source, offset)
    }
    try {
      for (let offset = 0; offset < bytes.length; offset += 1024) frames.push(...assembler.push(bytes.subarray(offset, offset + 1024)))
    } finally {
      Uint8Array.prototype.set = set
    }
    expect(frames).toHaveLength(1)
    expect(frames[0]!.payload.length).toBe(payload.length)
    expect(copied).toBeLessThanOrEqual(payload.length + 1024)
    expect(assembler.pendingBytes).toBe(2)
  })
})

describe("encodeFrame", () => {
  it("encodes a simple frame", () => {
    const payload = new Uint8Array([1, 2, 3])
    const frame = encodeFrame(0, payload)
    expect(frame[0]).toBe(0) // flags
    expect(frame[1]).toBe(0) // length high
    expect(frame[2]).toBe(0)
    expect(frame[3]).toBe(0)
    expect(frame[4]).toBe(3) // length low
    expect(frame.subarray(5)).toEqual(payload)
  })

  it("sets gzip flag when requested", () => {
    const payload = new Uint8Array([1, 2, 3])
    const frame = encodeFrame(FLAG_GZIP, payload)
    expect(frame[0]).toBe(FLAG_GZIP)
    // payload should be gzipped, longer than 3 bytes
    expect(frame.length).toBeGreaterThan(8)
  })
})

describe("decodeFramePayload", () => {
  it("limits expanded gzip bytes without mistaking malformed input for a size failure", () => {
    const encoded = encodeFrame(FLAG_GZIP, new Uint8Array(4_096))
    const frame = Array.from(streamFrames(encoded))[0]!
    expect(decodeFramePayload(frame, 4_096)).toHaveLength(4_096)
    expect(() => decodeFramePayload(frame, 4_095)).toThrow(FrameSizeError)
    expect(() => decodeFramePayload({ flags: 0, payload: new Uint8Array(51) }, 50)).toThrow(FrameSizeError)
    const malformed = () => decodeFramePayload({ flags: FLAG_GZIP, payload: Uint8Array.of(2, 3) })
    expect(malformed).toThrow()
    expect(malformed).not.toThrow(FrameSizeError)
  })

  it("returns payload as-is for unencoded frames", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5])
    const decoded = decodeFramePayload({ flags: 0, payload })
    expect(decoded).toEqual(payload)
  })

  it("decompresses gzipped payload", () => {
    const original = new Uint8Array([1, 2, 3, 4, 5])
    const encoded = encodeFrame(FLAG_GZIP, original)
    const frame = Array.from(streamFrames(encoded))[0]
    const decoded = decodeFramePayload(frame)
    expect(decoded).toEqual(original)
  })
})

describe("streamFrames", () => {
  it("parses a single frame", () => {
    const payload = new Uint8Array([10, 20, 30])
    const data = encodeFrame(0, payload)
    const frames = Array.from(streamFrames(data))
    expect(frames).toHaveLength(1)
    expect(frames[0].flags).toBe(0)
    expect(frames[0].payload).toEqual(payload)
  })

  it("parses multiple frames in one buffer", () => {
    const p1 = new Uint8Array([1])
    const p2 = new Uint8Array([2, 2])
    const data = new Uint8Array([...encodeFrame(0, p1), ...encodeFrame(0, p2)])
    const frames = Array.from(streamFrames(data))
    expect(frames).toHaveLength(2)
    expect(frames[0].payload).toEqual(p1)
    expect(frames[1].payload).toEqual(p2)
  })

  it("handles split chunks (incomplete frame)", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5])
    const full = encodeFrame(0, payload)
    // Only give first 7 bytes (5 header + 2 payload) — incomplete
    const partial = full.subarray(0, 7)
    const frames = Array.from(streamFrames(partial))
    expect(frames).toHaveLength(0)
  })

  it("yields complete frame from buffer with trailing data", () => {
    const payload = new Uint8Array([1, 2, 3])
    const full = encodeFrame(0, payload)
    // Append extra byte
    const withExtra = new Uint8Array([...full, 99])
    const frames = Array.from(streamFrames(withExtra))
    expect(frames).toHaveLength(1)
    expect(frames[0].payload).toEqual(payload)
  })

  it("skips frames where length exceeds remaining buffer", () => {
    // Buffer with a valid frame followed by truncated frame
    const p1 = new Uint8Array([1, 2, 3])
    const f1 = encodeFrame(0, p1)

    // Second frame with header claiming 100 bytes but buffer is too short
    const partialHeader = new Uint8Array([0, 0, 0, 0, 100])
    const data = new Uint8Array([...f1, ...partialHeader])

    const frames = Array.from(streamFrames(data))
    expect(frames).toHaveLength(1)
    expect(frames[0].payload).toEqual(p1)
  })
})

describe("encodeFrame round-trip", () => {
  it("encode → streamFrames → decode gives original data", () => {
    const original = new TextEncoder().encode("Hello, Cursor!")
    const encoded = encodeFrame(0, original)
    const frames = Array.from(streamFrames(encoded))
    expect(frames).toHaveLength(1)

    const decoded = decodeFramePayload(frames[0])
    expect(decoded).toEqual(original)
    expect(new TextDecoder().decode(decoded)).toBe("Hello, Cursor!")
  })

  it("gzip round-trip", () => {
    const original = new TextEncoder().encode("x".repeat(1000))
    const encoded = encodeFrame(FLAG_GZIP, original)
    expect(encoded.length).toBeLessThan(original.length + 100) // gzip should compress

    const frames = Array.from(streamFrames(encoded))
    const decoded = decodeFramePayload(frames[0])
    expect(decoded).toEqual(original)
  })
})
