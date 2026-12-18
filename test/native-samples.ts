import { randomInt } from "node:crypto"
import { crc32, deflateSync } from "node:zlib"

// Synthetic test data only. The second PDF page has no text operators or OCR
// layer. The same pixels can be sent as a separate PNG control. No input file,
// font package, renderer or network access is needed to generate the fixture.
const digits = [
  [14, 17, 17, 17, 17, 17, 14], [4, 12, 4, 4, 4, 4, 14], [14, 17, 1, 2, 4, 8, 31],
  [30, 1, 1, 14, 1, 1, 30], [2, 6, 10, 18, 31, 2, 2], [31, 16, 16, 30, 1, 1, 30],
  [6, 8, 16, 30, 17, 17, 14], [31, 1, 2, 4, 8, 8, 8], [14, 17, 17, 14, 17, 17, 14], [14, 17, 17, 15, 1, 2, 12],
]

function uint(value: number) {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value)
  return out
}

function chunk(name: string, data: Buffer) {
  const bytes = Buffer.concat([Buffer.from(name), data])
  return Buffer.concat([uint(data.length), bytes, uint(crc32(bytes))])
}

export function nativeSamples(first = String(randomInt(100000, 1000000)), scan = String(randomInt(100000, 1000000))) {
  if (![first, scan].every(x => /^\d{6}$/.test(x))) throw new Error("Expected two six-digit test codes")
  const width = 480, height = 160
  const pixels = Buffer.alloc(width * height, 255)
  for (let n = 0; n < scan.length; n++) {
    const glyph = digits[Number(scan[n])]!
    for (let y = 0; y < 70; y++) for (let x = 0; x < 50; x++) {
      if (glyph[Math.floor(y / 10)]! & (16 >> Math.floor(x / 10))) pixels[(y + 45) * width + 40 + n * 70 + x] = 0
    }
  }
  const rows = Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.of(0), pixels.subarray(y * width, (y + 1) * width)]))
  const png = Buffer.concat([Buffer.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk("IHDR", Buffer.concat([uint(width), uint(height), Buffer.of(8, 0, 0, 0, 0)])),
    chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))])
  const stream = (data: Buffer, extra = "") => Buffer.concat([
    Buffer.from(`<< ${extra} /Length ${data.length} >>\nstream\n`), data, Buffer.from("\nendstream"),
  ])
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 ${width} ${height}] >>`,
    "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /I 7 0 R >> >> /Contents 8 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream(Buffer.from(`BT /F1 56 Tf 110 65 Td (${first}) Tj ET`)),
    stream(deflateSync(pixels), `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`),
    stream(Buffer.from(`q ${width} 0 0 ${height} 0 0 cm /I Do Q`)),
  ]
  let pdf = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  objects.forEach((body, i) => {
    xref += `${String(pdf.length).padStart(10, "0")} 00000 n \n`
    pdf = Buffer.concat([pdf, Buffer.from(`${i + 1} 0 obj\n`), typeof body === "string" ? Buffer.from(body) : body, Buffer.from("\nendobj\n")])
  })
  pdf = Buffer.concat([pdf, Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`)])
  return { first, scan, pdf, png }
}
