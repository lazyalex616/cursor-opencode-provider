/** Structural wire values, including objects with a prototype. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

export function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/** Only for entries with unconditional oldest-first eviction. Owners retain
 * responsibility for copying values and managing resources in flight. */
export function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number, onEvict?: (item: V) => void): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.entries().next()
    if (oldest.done) break
    const [id, item] = oldest.value
    map.delete(id)
    if (item !== undefined) onEvict?.(item)
  }
}
