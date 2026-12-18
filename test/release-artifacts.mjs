// Run before npm publish. The TypeScript build does not produce the native PDF
// readers; a release must carry both platform binaries and their notices.
import assert from "node:assert/strict"
import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const readers = path.join(root, "dist", "pdf-reader")

function head(file, length) {
  const fd = openSync(file, "r")
  try {
    const bytes = Buffer.alloc(length)
    readSync(fd, bytes, 0, length, 0)
    return bytes
  } finally {
    closeSync(fd)
  }
}

const binaries = [
  { file: "win32-x64/cursor-pdf-reader.exe", magic: Buffer.from("MZ") },
  { file: "linux-x64/cursor-pdf-reader", magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
]
for (const { file, magic } of binaries) {
  const full = path.join(readers, file)
  assert.ok(existsSync(full), `Missing PDF reader dist/pdf-reader/${file}; build it before publishing`)
  assert.ok(statSync(full).size > 1024 * 1024, `PDF reader dist/pdf-reader/${file} is too small to be a release build`)
  assert.deepEqual(head(full, magic.length), magic, `PDF reader dist/pdf-reader/${file} is not a binary for its platform`)
}
for (const notice of ["LICENSE-grok-build", "THIRD_PARTY.md"]) {
  assert.ok(existsSync(path.join(readers, notice)), `Missing dist/pdf-reader/${notice}`)
}
console.log("release artifacts: both PDF readers and their notices are present")
