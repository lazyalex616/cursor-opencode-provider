import { expect, it } from "bun:test"
import { asRecord, rememberBounded, stringOrEmpty } from "../src/values.js"

it("accepts structural objects and preserves untrimmed strings", () => {
  const inherited = Object.create({ field: 1 })
  expect(asRecord(inherited)).toBe(inherited)
  for (const value of [null, undefined, [], false, 0, "text"]) expect(asRecord(value)).toBeUndefined()
  expect(stringOrEmpty("  value ")).toBe("  value ")
  expect(stringOrEmpty(42)).toBe("")
})

it("refreshes order without cleanup and releases only actual evictions after removal", () => {
  const entries = new Map<number, string>()
  const released: string[] = []
  const save = (key: number, value: string, capacity: number) => rememberBounded(entries, key, value, capacity, item => {
    expect([...entries.values()]).not.toContain(item)
    released.push(item)
  })
  save(0, "a", 2)
  save(1, "b", 2)
  save(0, "c", 2)
  expect(released).toEqual([])
  save(2, "d", 1)
  expect(released).toEqual(["b", "c"])
  expect([...entries]).toEqual([[2, "d"]])
})
