/** One incremental Connect envelope reader per fake HTTP/2 stream. Tests own
 * decompression, message decoding, responses and fault timing. */
export function clientFrames() {
  let pending = Buffer.alloc(0)
  return function* receive(chunk: Buffer) {
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 5) {
      const end = 5 + pending.readUInt32BE(1)
      if (pending.length < end) return
      const frame = { flags: pending[0]!, payload: pending.subarray(5, end) }
      pending = pending.subarray(end)
      yield frame
    }
  }
}
