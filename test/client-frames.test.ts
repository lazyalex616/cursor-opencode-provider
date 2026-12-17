import { expect, it } from "bun:test"
import { clientFrames } from "./client-frames.js"

it("splits coalesced and fragmented envelopes at every byte without sharing streams", () => {
  const bytes = Buffer.from([1, 0, 0, 0, 2, 17, 18, 0, 0, 0, 0, 0, 2, 0, 0, 0, 1, 19])
  const expected = [{ flags: 1, payload: Buffer.from([17, 18]) }, { flags: 0, payload: Buffer.alloc(0) },
    { flags: 2, payload: Buffer.from([19]) }]
  for (let i = 0; i <= bytes.length; i++) {
    const a = clientFrames(), b = clientFrames()
    const first = [...a(bytes.subarray(0, i))]
    expect([...b(bytes)]).toEqual(expected)
    expect([...first, ...a(bytes.subarray(i))]).toEqual(expected)
  }
})
