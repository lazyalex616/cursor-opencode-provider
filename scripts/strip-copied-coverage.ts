// Tests import extra copies of src/ from temporary directories so several
// module instances can share process state. Bun records those copies in lcov,
// and Codecov's path fixer maps them back onto src/, marking lines the copy
// never ran as misses. Keep only records whose source file lies inside this
// checkout; everything else is a copy.
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const file = process.argv[2] ?? "coverage/lcov.info"

/** A record's source path, resolved against the checkout with either separator. */
export function recordSource(record: string, base = root): string | undefined {
  const line = record.split(/\r?\n/).find(entry => entry.startsWith("SF:"))
  if (!line) return undefined
  return path.resolve(base, line.slice(3).trim().replace(/[\\/]/g, path.sep))
}

export function insideCheckout(source: string, base = root): boolean {
  const relative = path.relative(base, source)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
    && !relative.split(path.sep).includes("node_modules")
}

export function stripCopiedCoverage(text: string, base = root): { text: string; dropped: number } {
  const records = text.split("end_of_record\n")
  const kept = records.filter(record => {
    const source = recordSource(record, base)
    return source === undefined ? record.trim() === "" : insideCheckout(source, base)
  })
  return { text: kept.join("end_of_record\n"), dropped: records.length - kept.length }
}

if (import.meta.main) {
  const { text, dropped } = stripCopiedCoverage(readFileSync(file, "utf8"))
  writeFileSync(file, text)
  const outside = text.split("end_of_record\n").map(record => recordSource(record)).filter(source => source && !insideCheckout(source))
  if (outside.length) throw new Error(`coverage still lists ${outside.length} file(s) outside the checkout`)
  console.log(`stripped ${dropped} copied-module coverage record(s) from ${file}`)
}
