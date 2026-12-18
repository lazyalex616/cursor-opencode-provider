import { afterEach, describe, expect, it, mock, setSystemTime } from "bun:test"
import { cursorUsageRpc } from "../src/opencode2/usage-rpc.js"
import type { UsageState } from "../src/usage-cache.js"
import { localDay, USAGE_SNAPSHOT_VERSION } from "../src/usage-limits.js"
import { solidJsStub } from "./solid-js-stub.js"

/**
 * Stand-ins for the modules the OpenCode TUI provides: nodes are plain objects
 * and accessors are read on demand, enough to check what the plugin renders.
 */
interface Node { tag: string; props: Record<string, unknown> }
mock.module("@opentui/solid", () => ({
  createElement: (tag: string): Node => ({ tag, props: {} }),
  spread: (node: Node, props: Record<string, unknown>) => { node.props = props },
}))
mock.module("solid-js", () => solidJsStub)

const { default: plugin, USAGE_SETTINGS_KEY } = await import("../src/tui/index.js")
const { USAGE_CLOCK_MS, USAGE_POLL_MS } = await import("../src/usage-feed.js")

function value(input: unknown): unknown {
  let current = input
  while (typeof current === "function") current = (current as () => unknown)()
  return current
}

/** Each node's theme color, from its `fg` or its `style.fg`, paired with its text. */
function colors(node: unknown): [string, string][] {
  const resolved = value(node)
  if (Array.isArray(resolved)) return resolved.flatMap(colors)
  if (resolved === null || typeof resolved !== "object") return []
  const props = (resolved as Node).props
  const fg = props.fg ?? (props.style as { fg?: unknown } | undefined)?.fg
  const own: [string, string][] = typeof fg === "string" ? [[fg, text(resolved)]] : []
  return [...own, ...colors(props.children)]
}

function text(node: unknown): string {
  const resolved = value(node)
  if (resolved === null || resolved === undefined) return ""
  if (Array.isArray(resolved)) return resolved.map(text).join("\n")
  if (typeof resolved === "string") return resolved
  return text((resolved as Node).props.children)
}

const NOW = Date.now()
const state: UsageState = {
  snapshot: {
    version: USAGE_SNAPSHOT_VERSION,
    fetchedAt: NOW,
    period: "monthly",
    lanes: [{ id: "total", label: "Total", usedPercent: 25 }],
    plan: { name: "Pro" },
  },
}

function host(options: { get?: () => Promise<unknown>; provider?: string } = {}) {
  const settings: { enabled: boolean; open?: boolean } = { enabled: true }
  const calls: unknown[] = []
  const slots = new Map<string, (input: Record<string, unknown>) => unknown>()
  let layer: (() => { commands: readonly { id: string; title: string; run: () => void }[] }) | undefined
  let changed: ((event: { data?: unknown }) => void) | undefined
  const definitions: unknown[] = []
  const subscriptions: string[] = []
  const disposed: string[] = []
  const ctx = {
    client: {
      rpc: (definition: unknown) => {
        definitions.push(definition)
        return {
          get: async (input: unknown) => {
            calls.push(input)
            return options.get ? options.get() : state
          },
          events: {
            on: (name: string, handler: (event: { data?: unknown }) => void) => {
              subscriptions.push(name)
              changed = handler
              return () => { disposed.push("events") }
            },
          },
        }
      },
    },
    data: { session: { get: () => ({ model: { providerID: options.provider ?? "cursor" } }) } },
    theme: { text: { base: "base", muted: "muted", action: { primary: { base: "accent" } }, feedback: { warning: { base: "warn" }, error: { base: "err" } } } },
    keymap: { layer: (factory: typeof layer) => { layer = factory } },
    storage: {
      store: (key: string, init: { initial: object }) => {
        expect(key).toBe(USAGE_SETTINGS_KEY)
        expect(init.initial).toEqual({ enabled: true, open: true })
        return [settings, async (mutate: (draft: typeof settings) => void) => mutate(settings)] as const
      },
    },
    ui: {
      slot: (claim: { append: string; render: (input: Record<string, unknown>) => unknown }) => {
        slots.set(claim.append, claim.render)
        return () => { disposed.push(claim.append) }
      },
    },
  }
  const command = (id: string) => layer!().commands.find((entry) => entry.id === id)!
  return {
    ctx,
    settings,
    calls,
    definitions,
    subscriptions,
    slots,
    command,
    disposed,
    subscribed: () => changed !== undefined,
    changed: (data: unknown) => changed!({ data }),
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe("Cursor usage TUI plugin", () => {
  let cleanup: (() => void) | undefined
  afterEach(() => { cleanup?.(); cleanup = undefined })

  it("renders the sidebar block and the footer line for a Cursor session", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    expect(plugin.id).toBe("cursor.usage")
    expect(h.calls).toEqual([{}])
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("剩余 75.00%")
    h.command("cursor.usage.details").run()
    const sidebar = text(h.slots.get("sidebar.content")!({ sessionID: "s" })).split("\n")
    expect(sidebar.slice(0, 4)).toEqual(["▼", "Grok Build Usage", " · Pro", "Total 75.00% left"])
    expect(sidebar[4]).toBe("━".repeat(27))
    expect(sidebar[5]).toBe("─".repeat(9))
    expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("剩余 75.00%")
    expect(text(h.slots.get("prompt.footer.status")!({}))).toBe("")
  })

  it("puts Total last and CodexBar's cost grid below the cards, a blank row apart", async () => {
    const spend = { days: 7, since: 0, meteredUsd: 338.33, costUsd: 338.48, tokens: 1_500, requests: 3, today: { day: localDay(Date.now()), costUsd: 70.28 } }
    const h = host({
      get: async () => ({
        snapshot: {
          ...state.snapshot!,
          lanes: [{ id: "total", label: "Total", usedPercent: 25 }, { id: "cursor", label: "Cursor", usedPercent: 50 }],
          spend,
        },
      }),
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.command("cursor.usage.details").run()
    const section = value(h.slots.get("sidebar.content")!({ sessionID: "s" })) as Node
    expect(section.props.gap).toBe(1)
    const parts = value(section.props.children) as Node[]
    expect(parts.map((part) => text(part).split("\n")[0])).toEqual(["▼", "Cursor 50.00% left", "Total 75.00% left", "Grok Build metered"])
    const grid = value(parts[3]!.props.children) as Node[]
    expect(grid.map((row) => text(row).split("\n"))).toEqual([
      ["Grok Build metered", "$338.33", "Today", "$70.28"],
      ["Last 7 days Cost", "$338.48", "Last 7 days tokens", new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(1_500)],
      ["Requests", "3", ""],
    ])
  })

  it("retries until the server registers the RPC, then follows changes; no footer outside Cursor sessions", async () => {
    let answers = 0
    const h = host({
      get: () => ++answers === 1 ? Promise.reject({ type: "NotFound", message: "no rpc" }) : Promise.resolve(state),
      provider: "anthropic",
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    expect(h.subscribed()).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    await settle()
    expect(answers).toBe(2)
    expect(h.subscribed()).toBe(true)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("剩余 75.00%")
    expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("")
    h.changed({ snapshot: { ...state.snapshot!, lanes: [{ id: "total", label: "Total", usedPercent: 90 }] } })
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("剩余 10.00%")
  })

  it("ticks the reset clock every 30 seconds and polls once per five minutes on one subscription", async () => {
    const realSetInterval = globalThis.setInterval
    const ticks: (() => void)[] = []
    const h = host({ get: async () => ({ snapshot: { ...state.snapshot!, resetsAt: NOW + 60_000 } }) })
    try {
      setSystemTime(new Date(NOW))
      globalThis.setInterval = ((tick: () => void, delay: number) => {
        expect(delay).toBe(30_000)
        ticks.push(tick)
        return realSetInterval(() => {}, 1 << 30)
      }) as typeof setInterval
      cleanup = plugin.setup(h.ctx as never)
      globalThis.setInterval = realSetInterval
      await settle()
      expect(ticks).toHaveLength(1)
      expect(h.definitions).toEqual([cursorUsageRpc])
      expect(h.calls).toEqual([{}])
      expect(USAGE_POLL_MS).toBe(300_000)
      h.command("cursor.usage.details").run()
      const sidebar = h.slots.get("sidebar.content")!({ sessionID: "s" })
      expect(text(sidebar)).toContain("Resets in 1m")
      setSystemTime(new Date(NOW + USAGE_CLOCK_MS))
      ticks[0]!()
      expect(text(sidebar)).toContain("Resets in 0m")
      setSystemTime(new Date(NOW + USAGE_POLL_MS - 1))
      ticks[0]!()
      expect(h.calls).toEqual([{}])
      setSystemTime(new Date(NOW + USAGE_POLL_MS))
      ticks[0]!()
      await settle()
      expect(h.calls).toEqual([{}, {}])
      expect(h.subscriptions).toEqual(["changed"])
      h.command("cursor.usage.toggle").run()
      await settle()
      setSystemTime(new Date(NOW + 2 * USAGE_POLL_MS))
      ticks[0]!()
      expect(h.calls).toEqual([{}, {}])
      h.command("cursor.usage.toggle").run()
      await settle()
      expect(h.calls).toEqual([{}, {}, {}])
      expect(h.subscriptions).toEqual(["changed"])
    } finally {
      globalThis.setInterval = realSetInterval
      setSystemTime()
    }
  })

  it("updates detail cards, extra usage and the footer from the same event", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const sidebar = h.slots.get("sidebar.content")!({ sessionID: "s" })
    const footer = h.slots.get("prompt.footer.status")!({ sessionID: "s" })
    expect(text(sidebar)).not.toContain("Total 75.00% left")
    h.command("cursor.usage.details").run()
    expect(text(sidebar)).toContain("Total 75.00% left")
    h.changed({ snapshot: { ...state.snapshot!, lanes: [{ id: "total", label: "Total", usedPercent: 100 }],
      extra: { usedUsd: 5, limitUsd: 20, pooled: false } } })
    expect(colors(sidebar)).toContainEqual(["err", "Total 0.00% left"])
    expect(text(sidebar)).toContain("Extra usage: $5.00 / $20.00")
    expect(colors(footer)).toEqual([["err", "剩余 0.00%"]])
    h.command("cursor.usage.details").run()
    expect(text(sidebar)).not.toContain("Total 0.00% left")
    expect(colors(sidebar)).toContainEqual(["err", "剩余 0.00%"])
    expect(h.calls).toEqual([{}])
  })

  it("ignores a late RPC answer after the TUI unloads and subscribes on a new setup", async () => {
    let finish!: (value: UsageState) => void
    const first = host({ get: () => new Promise(resolve => { finish = resolve }) })
    const stop = plugin.setup(first.ctx as never)
    stop()
    finish(state)
    await settle()
    expect(first.subscriptions).toEqual([])
    const next = host()
    cleanup = plugin.setup(next.ctx as never)
    await settle()
    expect(next.subscriptions).toEqual(["changed"])
    expect(text(next.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("剩余 75.00%")
  })

  it("keeps a pushed update when an older refresh answers or fails after it", async () => {
    const pending: { resolve: (value: UsageState) => void; reject: (error: unknown) => void }[] = []
    let answers = 0
    const h = host({ get: () => ++answers === 1 ? Promise.resolve(state) : new Promise((resolve, reject) => { pending.push({ resolve, reject }) }) })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const footer = () => text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))
    const at = (usedPercent: number): UsageState => ({ snapshot: { ...state.snapshot!, lanes: [{ id: "total", label: "Total", usedPercent }] } })
    h.command("cursor.usage.refresh").run()
    await settle()
    h.changed(at(60))
    pending.shift()!.resolve(at(40))
    await settle()
    expect(footer()).toBe("剩余 40.00%")
    h.command("cursor.usage.refresh").run()
    await settle()
    h.changed(at(80))
    pending.shift()!.reject({ type: "Internal", message: "late failure" })
    await settle()
    expect(footer()).toBe("剩余 20.00%")
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).not.toContain("Last update failed")
  })

  it("shows a failed refresh with the RPC failure's message", async () => {
    let answers = 0
    const h = host({ get: () => ++answers === 1 ? Promise.resolve(state) : Promise.reject({ type: "Internal", message: "server gone" }) })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.command("cursor.usage.refresh").run()
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Last update failed")
  })

  it("collapses to its title and lane summary, like the MCP section", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const sidebar = h.slots.get("sidebar.content")!({ sessionID: "s" })
    const header = () => (value((value(sidebar) as Node).props.children) as Node[])[0]!
    ;(header().props.onMouseDown as () => void)()
    await settle()
    expect(h.settings).toMatchObject({ open: false })
    expect(text(sidebar).split("\n")).toEqual(["▶", "Grok Build Usage", " (剩余 75.00%)"])
    h.changed({ snapshot: { ...state.snapshot!, lanes: [{ id: "cursor", label: "Cursor", usedPercent: 17.5 },
      { id: "thirdParty", label: "Third Party", usedPercent: 99.8 }] } })
    expect(colors(sidebar)).toContainEqual(["err", " (剩余 0.20%)"])
    expect(colors(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toEqual([["err", "剩余 0.20%"]])
    ;(header().props.onMouseDown as () => void)()
    await settle()
    expect(colors(sidebar)).toContainEqual(["err", "剩余 0.20%"])
  })

  it("colors each line by its tone from the host theme", async () => {
    const spend = { days: 7, since: 0, meteredUsd: 1, costUsd: 2, tokens: 3, requests: 4, today: { day: localDay(Date.now()), costUsd: 6 } }
    const h = host({
      get: async () => ({
        snapshot: {
          ...state.snapshot!,
          lanes: [
            { id: "total", label: "Total", usedPercent: 25 },
            { id: "cursor", label: "Cursor", usedPercent: 95 },
            { id: "thirdParty", label: "Third Party", usedPercent: 100 },
          ],
          resetsAt: NOW + 5 * 24 * 60 * 60_000,
          spend,
        },
      }),
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.command("cursor.usage.details").run()
    const sidebar = colors(h.slots.get("sidebar.content")!({ sessionID: "s" }))
    const of = (line: string) => sidebar.filter(([, text]) => text === line).map(([fg]) => fg)
    expect(of("▼")).toEqual(["base"])
    expect(of(" · Pro")).toEqual(["muted"])
    expect(of("Total 75.00% left")).toEqual(["base"])
    expect(of("Cursor 5.00% left")).toEqual(["err"])
    expect(of("Third Party 0.00% left")).toEqual(["err"])
    expect(of("━".repeat(27))).toEqual(["accent"])
    expect(of("━".repeat(2))).toEqual(["err"])
    expect(of("─".repeat(36))).toEqual(["muted"])
    expect(sidebar.filter(([, text]) => text.startsWith("Resets in")).map(([fg]) => fg)).toEqual(["muted", "muted", "muted"])
    expect(of("Grok Build metered")).toEqual(["muted"])
    expect(of("$1.00")).toEqual(["base"])
    expect(colors(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toEqual([["base", "剩余 75.00%"]])
  })

  it("toggles off and on, refreshes on request, and cleans up", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    expect(h.command("cursor.usage.toggle").title).toBe("Hide Grok Build usage")
    h.command("cursor.usage.toggle").run()
    await settle()
    expect(h.settings.enabled).toBe(false)
    expect(h.command("cursor.usage.toggle").title).toBe("Show Grok Build usage")
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("")
    h.command("cursor.usage.refresh").run()
    expect(h.calls).toEqual([{}])

    h.command("cursor.usage.toggle").run()
    await settle()
    expect(h.settings.enabled).toBe(true)
    expect(h.calls).toEqual([{}, {}])
    await settle()
    h.command("cursor.usage.refresh").run()
    expect(h.calls).toEqual([{}, {}, { refresh: true }])
    await settle()
    expect(h.subscriptions).toEqual(["changed"])
    expect(h.definitions).toEqual([cursorUsageRpc])
    cleanup()
    cleanup = undefined
    expect(h.disposed.sort()).toEqual(["events", "prompt.footer.status", "sidebar.content"])
  })
})
