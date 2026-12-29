import { afterEach, describe, expect, it, spyOn } from "bun:test"
import * as ui from "../src/usage-ui.js"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resetClientVersionCache } from "../src/protocol/client-version.js"
import { registerCursorUsage } from "../src/opencode2/usage.js"
import { cursorUsageRpc } from "../src/opencode2/usage-rpc.js"
import type { PluginContext } from "../src/opencode2/types.js"
import { resetUsageCacheForTests, usageAccountKey, type UsageState } from "../src/usage-cache.js"
import { USAGE_CACHE_DIR } from "../src/shared.js"
import { processShared } from "../src/process-shared.js"
import { useTempHostCache } from "./host-cache.js"

useTempHostCache()

const roots: string[] = []
const realFetch = globalThis.fetch

afterEach(async () => {
  globalThis.fetch = realFetch
  resetClientVersionCache()
  resetUsageCacheForTests()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function jwt(sub: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "none" })}.${part({ sub, exp: 9_999_999_999 })}.sig`
}

const usage = {
  billingCycleStart: "1900000000000",
  billingCycleEnd: "1902592000000",
  planUsage: { includedSpend: 500, limit: 1000 },
}

/** Answers DashboardService calls; `status` may vary per call. */
function serveDashboard(status: () => number = () => 200) {
  const calls: { url: string; token: string | null }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, token: new Headers(init?.headers).get("authorization") })
    const code = status()
    if (code !== 200) return new Response("refused", { status: code })
    return Response.json(url.endsWith("/GetPlanInfo") ? { planInfo: { planName: "Pro" } } : usage)
  }) as typeof fetch
  return calls
}

interface Harness {
  readonly ctx: Pick<PluginContext, "rpc" | "integration" | "session">
  readonly handlers: () => {
    get: (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>
    setEnabled: (input: { enabled: boolean; ifUnset?: boolean }, context: { signal: AbortSignal }) => Promise<unknown>
  }
  readonly emitted: UsageState[]
  readonly definitions: unknown[]
  disposed: number
  token: string | undefined
  provider: string
  /** Makes the credential lookup fail. */
  loadFailure?: Error
  beforeResolve?: () => Promise<void>
  /** Makes `changed` events fail to send. */
  emitFailure?: Error
  failedEmission?: UsageState
}

function harness(): Harness {
  let registered: Harness["handlers"] extends () => infer H ? H : never
  const state: Harness = {
    handlers: () => registered,
    emitted: [],
    definitions: [],
    disposed: 0,
    token: jwt("auth0|user-a"),
    provider: "cursor",
    ctx: undefined as never,
  }
  ;(state as { ctx: Harness["ctx"] }).ctx = {
    rpc: {
      register: async (definition, handlers) => {
        state.definitions.push(definition)
        registered = handlers as typeof registered
        return {
          dispose: async () => { state.disposed++ },
          events: {
            emit: async (_name: string, data: Record<string, unknown>) => {
              if (state.emitFailure) {
                state.failedEmission = data as unknown as UsageState
                throw state.emitFailure
              }
              state.emitted.push(data as unknown as UsageState)
            },
          },
        }
      },
    },
    integration: {
      connection: {
        active: async () => state.token === undefined ? undefined : { type: "credential", id: "c1", label: "Cursor" },
        resolve: async () => {
          if (state.beforeResolve) await state.beforeResolve()
          if (state.loadFailure) throw state.loadFailure
          return state.token === undefined ? undefined : { type: "key", key: state.token }
        },
      },
    } as unknown as PluginContext["integration"],
    session: {
      get: async () => ({ id: "s", location: { directory: "/w" }, model: { providerID: state.provider, id: "auto" } }),
    } as unknown as PluginContext["session"],
  }
  return state
}

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(os.tmpdir(), "cursor-usage-rpc-"))
  roots.push(value)
  return value
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5))
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("cursor.usage RPC", () => {
  it("is skipped by a host without an RPC domain", async () => {
    const { ctx } = harness()
    expect(await registerCursorUsage({ ...ctx, rpc: undefined })).toBeUndefined()
  })

  it("registers the definition and serves the shared snapshot", async () => {
    const calls = serveDashboard()
    const h = harness()
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    expect(h.definitions).toEqual([cursorUsageRpc])
    const signal = new AbortController().signal
    const first = await h.handlers().get({}, { signal }) as UsageState
    expect(first.snapshot?.lanes).toEqual([{ id: "total", label: "Total", usedPercent: 50, spentUsd: 5, limitUsd: 10 }])
    expect(first.snapshot?.plan).toEqual({ name: "Pro" })
    expect(calls).toHaveLength(3)
    expect(calls.every((call) => call.token === `Bearer ${h.token}`)).toBe(true)
    // Within the refresh window a read serves the cache; an explicit refresh past 30 s fetches.
    now += 60_000
    await h.handlers().get(undefined, { signal })
    expect(calls).toHaveLength(3)
    await h.handlers().get({ refresh: true }, { signal })
    expect(calls).toHaveLength(6)
    await service.dispose()
    expect(h.disposed).toBe(1)
  })

  describe("display switch", () => {
    const signal = new AbortController().signal
    const get = (h: Harness, input = {}) => h.handlers().get(input, { signal }) as Promise<UsageState>
    const setEnabled = (h: Harness, enabled: boolean, ifUnset?: boolean) =>
      h.handlers().setEnabled(ifUnset ? { enabled, ifUnset: true } : { enabled }, { signal }) as Promise<UsageState>
    const OFF = { snapshot: null, disabled: true } as const
    const previous = process.env.CURSOR_USAGE_UI
    afterEach(() => {
      if (previous === undefined) delete process.env.CURSOR_USAGE_UI
      else process.env.CURSOR_USAGE_UI = previous
    })

    it("CURSOR_USAGE_UI=0 answers disabled without a login or a request, until turned on", async () => {
      process.env.CURSOR_USAGE_UI = "0"
      const calls = serveDashboard()
      const h = harness()
      h.loadFailure = new Error("the login must not be read")
      const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
      expect(await get(h)).toEqual(OFF)
      expect(await get(h, { refresh: true })).toEqual(OFF)
      service.executionEnded("s")
      service.credentialChanged()
      await settle()
      expect(calls).toHaveLength(0)
      expect(h.emitted.every((state) => state.disabled)).toBe(true)

      h.loadFailure = undefined
      const on = await setEnabled(h, true)
      expect(on.disabled).toBeUndefined()
      expect(on.snapshot?.plan).toEqual({ name: "Pro" })
      expect(h.emitted.at(-1)).toEqual(on)
      await service.dispose()
    })

    it("turns every Location and process off and on, and keeps new usage to itself while off", async () => {
      serveDashboard()
      const cacheRoot = await root()
      const [a, b] = [harness(), harness()]
      const services = [(await registerCursorUsage(a.ctx, { cacheRoot }))!, (await registerCursorUsage(b.ctx, { cacheRoot }))!]
      await get(a)
      await get(b)

      // File events arrive late or twice on some systems: the last state counts, and no usage follows it.
      expect(await setEnabled(a, false)).toEqual(OFF)
      expect(a.emitted.at(-1)).toEqual(OFF)
      await until(() => b.emitted.at(-1)?.disabled === true)
      expect(b.emitted.at(-1)).toEqual(OFF)
      a.emitted.length = b.emitted.length = 0
      expect(await get(b)).toEqual(OFF)

      // Another process stores newer usage: not news while off.
      const file = path.join(cacheRoot, USAGE_CACHE_DIR, `${usageAccountKey(a.token!).key}.json`)
      const record = JSON.parse(await readFile(file, "utf8")) as { updatedAt: number }
      await writeFile(file, JSON.stringify({ ...record, updatedAt: record.updatedAt + 1 }))
      await new Promise((resolve) => setTimeout(resolve, 2_200))
      expect([...a.emitted, ...b.emitted].every((state) => state.disabled)).toBe(true)

      await setEnabled(b, true)
      await until(() => a.emitted.at(-1)?.snapshot != null)
      expect(a.emitted.at(-1)?.snapshot?.plan).toEqual({ name: "Pro" })

      // A disposed Location follows nothing.
      await services[0]!.dispose()
      const heard = a.emitted.length
      await setEnabled(b, false)
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(a.emitted).toHaveLength(heard)
      await services[1]!.dispose()
      const shared = processShared("usage-limits.v2", () => ({ watchers: new Map<string, unknown>() }))
      expect(shared.watchers.size).toBe(0)
    }, 20_000)

    it("a fetch that outlasts the switch does not bring the display back", async () => {
      serveDashboard()
      const dashboard = globalThis.fetch
      let release = () => {}
      const held = new Promise<void>((resolve) => { release = resolve })
      let started = () => {}
      const fetching = new Promise<void>((resolve) => { started = resolve })
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        started()
        await held
        return dashboard(input, init)
      }) as typeof fetch
      const h = harness()
      const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
      const first = get(h)
      try {
        await fetching
        expect(await setEnabled(h, false)).toEqual(OFF)
        release()
        expect(await first).toEqual(OFF)
        await settle()
        // The directory watch can see the rename before setEnabled returns.
        // Both paths may announce OFF, but neither may publish the late usage.
        expect(h.emitted.length).toBeGreaterThan(0)
        for (const state of h.emitted) expect(state).toEqual(OFF)
      } finally {
        release()
        await service.dispose()
      }
    })

    it("reports a switch it cannot save, and one whose usage cannot be read", async () => {
      serveDashboard()
      const cacheRoot = await root()
      const h = harness()
      const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
      await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR), "")
      await expect(setEnabled(h, false)).rejects.toThrow()
      expect(h.emitted).toEqual([])
      await service.dispose()
    })

    it("ifUnset adopts an unset switch once without undoing a later explicit show", async () => {
      serveDashboard()
      const cacheRoot = await root()
      const h = harness()
      const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
      try {
        expect(await setEnabled(h, false, true)).toEqual(OFF)
        expect(h.emitted).toEqual([OFF])

        const shown = await setEnabled(h, true)
        expect(shown.disabled).toBeUndefined()
        expect(shown.snapshot?.plan).toEqual({ name: "Pro" })
      } finally {
        await service.dispose()
      }

      // Restart against the same files. A late watch event for the explicit show
      // belongs to the first client, not to this client's ifUnset retry.
      const restarted = harness()
      const next = (await registerCursorUsage(restarted.ctx, { cacheRoot }))!
      try {
        const kept = await setEnabled(restarted, false, true)
        expect(kept.disabled).toBeUndefined()
        expect(kept.snapshot?.plan).toEqual({ name: "Pro" })
        expect(restarted.emitted).toEqual([])
      } finally {
        await next.dispose()
      }
    })
  })

  it("stores fresh RPC data through a broken website setting and retries the summary on schedule", async () => {
    const h = harness()
    const cacheRoot = await root()
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot, now: () => now }))!
    const get = (input = {}) => h.handlers().get(input, { signal: new AbortController().signal }) as Promise<UsageState>
    const previous = process.env.CURSOR_WEBSITE_URL
    const site = "https://dashboard.example.test"
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith("/GetMe")) return Response.json({ teamId: 7 })
      if (url.endsWith("/GetPlanInfo")) return Response.json({ planInfo: { planName: "Enterprise" } })
      if (url === site + "/api/usage-summary?teamId=7") {
        return Response.json({ individualUsage: { overall: { used: 2, limit: 10 } } })
      }
      return Response.json({})
    }) as typeof fetch
    try {
      process.env.CURSOR_WEBSITE_URL = site
      const first = await get()
      now += 31_000
      process.env.CURSOR_WEBSITE_URL = ""
      const refreshed = await get({ refresh: true })
      const file = path.join(cacheRoot, USAGE_CACHE_DIR, usageAccountKey(h.token!).key + ".json")
      const saved = JSON.parse(await readFile(file, "utf8"))
      process.env.CURSOR_WEBSITE_URL = site
      now += 300_000
      const next = await get()
      expect(first.snapshot?.lanes[0]?.usedPercent).toBe(20)
      expect(refreshed).toEqual({ snapshot: expect.objectContaining({ fetchedAt: now - 300_000, lanes: [] }) })
      expect(saved.snapshot).toEqual(refreshed.snapshot)
      expect(saved).not.toHaveProperty("retryAt")
      expect(next.snapshot?.lanes).toEqual(first.snapshot!.lanes)
      expect(next.snapshot?.fetchedAt).toBe(now)
      expect(calls).toHaveLength(13)
    } finally {
      if (previous === undefined) delete process.env.CURSOR_WEBSITE_URL
      else process.env.CURSOR_WEBSITE_URL = previous
      await service.dispose()
    }
  })

  it("reads only a selected scope the active login belongs to, including after a switch", async () => {
    const h = harness()
    const first = h.token!
    const calls: { url: string; headers: Headers; body: unknown }[] = []
    let configured = " 111 "
    const provider = { get: async () => ({ data: { headers: {
      "X-Cursor-Team-Id": configured, authorization: "unrelated", "x-other": "unrelated",
    } } }) }
    const cacheRoot = await root()
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot }))!
    const get = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, headers, body: JSON.parse(String(init?.body ?? "{}")) })
      const a = headers.get("authorization") === `Bearer ${first}`
      if (url.endsWith("/GetTeams")) return Response.json({ teams: a ? [{ id: 111 }, { id: "333" }] : [{ id: 222 }] })
      if (url.endsWith("/GetMe")) return Response.json({ teamId: a ? 999 : 222 })
      if (url.includes("/api/usage-summary")) {
        const used = Number(new URL(url).searchParams.get("teamId")) / 111
        return Response.json({ individualUsage: { overall: { used, limit: 10 } } })
      }
      return Response.json({})
    }) as typeof fetch
    try {
      const [a, concurrent] = await Promise.all([get(), get()])
      expect(a.snapshot?.lanes[0]?.usedPercent).toBe(10)
      expect(concurrent).toEqual(a)
      expect(await get()).toEqual(a)
      expect(calls).toHaveLength(5)
      expect(calls[0]!.url).toEndWith("/GetTeams")
      expect(calls[0]!.body).toEqual({ activeOnly: true, includePersonalTeam: true })
      expect(calls[0]!.headers.get("x-cursor-team-id")).toBeNull()
      for (const call of calls.slice(1, 4)) {
        expect(call.headers.get("x-cursor-team-id")).toBe("111")
        expect(call.headers.get("x-other")).toBeNull()
        expect(call.headers.get("authorization")).toBe(`Bearer ${first}`)
      }
      expect(calls[4]!.url).toEndWith("/api/usage-summary?teamId=111")
      expect(calls[4]!.headers.has("x-cursor-team-id")).toBe(false)
      expect(calls[4]!.headers.has("authorization")).toBe(false)
      configured = "333"
      expect((await get()).snapshot?.lanes[0]?.usedPercent).toBe(30)
      const offset = calls.length
      h.token = jwt("auth0|user-b")
      expect((await get()).snapshot?.lanes[0]?.usedPercent).toBe(20)
      expect(calls.slice(offset).every(c => !c.headers.has("x-cursor-team-id"))).toBe(true)
      expect(calls.at(-1)?.url).toEndWith("/api/usage-summary?teamId=222")
      expect((await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).sort()).toEqual([
        usageAccountKey(first, 111), usageAccountKey(first, 333), usageAccountKey(h.token),
      ].map(x => x.key + ".json").sort())
    } finally {
      await service.dispose()
    }
  })

  it.each(["current", "no-field", "no-provider", "headers-get", "invalid"] as const)(
    "prefers grokbuild and consults the old provider when the preferred selection is absent (%s)", async scenario => {
      const h = harness()
      const lookedUp: string[] = []
      const accounts: string[] = []
      const active = h.ctx.integration.connection.active
      const integration = {
        ...h.ctx.integration,
        connection: { ...h.ctx.integration.connection, active: (id: string) => { accounts.push(id); return active(id) } },
      }
      const provider = { get: async ({ providerID }: { providerID: string }) => {
        lookedUp.push(providerID)
        if (providerID === "grokbuild" && scenario === "no-provider") throw new Error("not installed")
        if (providerID === "grokbuild" && scenario === "headers-get") {
          const headers = { get: (key: string) => key === "x-cursor-team-id" ? "222" : null }
          return { data: { headers: headers as unknown as Record<string, string> } }
        }
        const headers: Record<string, string> = {}
        if (providerID === "cursor") headers["x-cursor-team-id"] = "111"
        else if (scenario !== "no-field") headers["X-Cursor-Team-ID"] = scenario === "current" ? "222" : "0"
        return { data: { headers } }
      } }
      const scopes: (string | null)[] = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/GetTeams")) return Response.json({ teams: [{ id: 111 }, { id: 222 }] })
        scopes.push(new Headers(init?.headers).get("x-cursor-team-id"))
        return Response.json(usage)
      }) as typeof fetch
      const service = (await registerCursorUsage({ ...h.ctx, provider, integration }, { cacheRoot: await root() }))!
      try {
        await h.handlers().get({}, { signal: new AbortController().signal })
        const fallback = scenario === "no-provider" || scenario === "no-field"
        expect(lookedUp).toEqual(fallback ? ["grokbuild", "cursor"] : ["grokbuild"])
        expect(accounts).toEqual(["cursor"])
        expect(scopes).toEqual(Array(3).fill(fallback ? "111" : scenario === "invalid" ? null : "222"))
      } finally {
        await service.dispose()
      }
    },
  )

  it("ignores a late selection when the same login has already returned to its previous allowance", async () => {
    const h = harness()
    let selected = "222"
    const provider = { get: async () => ({ data: { headers: { "x-cursor-team-id": selected } } }) }
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot: await root() }))!
    const gate = Promise.withResolvers<void>()
    let checks = 0
    const scopes: (string | null)[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/GetTeams")) {
        if (++checks === 2) await gate.promise
        return Response.json({ teams: [{ id: 111 }, { id: 222 }] })
      }
      const id = new Headers(init?.headers).get("x-cursor-team-id")
      scopes.push(id)
      return Response.json({ ...usage, planUsage: { includedSpend: id === "222" ? 700 : 100, limit: 1000 } })
    }) as typeof fetch
    const read = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    try {
      const first = await read()
      expect(first.snapshot?.lanes[0]?.usedPercent).toBe(70)
      selected = "111"
      const pending = read()
      await until(() => checks === 2)
      selected = "222"
      expect(await read()).toEqual(first)
      gate.resolve()
      expect(await pending).toEqual(first)
      expect(scopes).toEqual(["222", "222", "222"])
    } finally {
      gate.resolve()
      await service.dispose()
    }
  })

  it("does not consult memberships or forward malformed or unavailable provider headers", async () => {
    const h = harness()
    const calls = serveDashboard()
    let headers: unknown
    const provider = {
      get: async () => {
        if (headers instanceof Error) throw headers
        return { data: { headers: headers as Record<string, string> } }
      },
    }
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot: await root(), now: () => now }))!
    try {
      for (headers of [
        new Error("not ready"), undefined, { "X-Cursor-Team-ID": "12", "x-cursor-team-id": "34" },
        ...[12, true, "", " ", "0", "-1", "0x2a", "1e2", "2.5", "2147483648", "42\nother: 1"].map(value => ({ "x-cursor-team-id": value })),
      ]) {
        const offset = calls.length
        const read = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
        expect(read.snapshot?.lanes[0]?.usedPercent).toBe(50)
        expect(calls.slice(offset)).toHaveLength(3)
        now += 300_001
      }
    } finally {
      await service.dispose()
    }
  })

  it("falls back to the active account on a failed membership check without creating a scoped snapshot", async () => {
    const h = harness()
    const headers = new Headers({ "x-cursor-team-id": "111" })
    const provider = { get: async () => ({ data: { headers: headers as unknown as Record<string, string> } }) }
    const cacheRoot = await root()
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot }))!
    const scopes: (string | null)[] = []
    let checks = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/GetTeams")) {
        checks++
        return new Response("private", { status: 503 })
      }
      scopes.push(new Headers(init?.headers).get("x-cursor-team-id"))
      return Response.json(usage)
    }) as typeof fetch
    try {
      const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
      expect(state.snapshot?.lanes[0]?.usedPercent).toBe(50)
      expect(scopes).toEqual([null, null, null])
      expect(checks).toBe(1)
      expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual([usageAccountKey(h.token!).key + ".json"])
    } finally {
      await service.dispose()
    }
  })

  for (const end of ["switch", "hide", "dispose"] as const) it(`drops a late membership response after ${end}`, async () => {
    const h = harness()
    const first = h.token!
    const provider = { get: async () => ({ data: { headers: { "x-cursor-team-id": "111" } } }) }
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot: await root() }))!
    const gate = Promise.withResolvers<void>()
    let pending = false
    const tokens: (string | null)[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get("authorization")
      if (String(input).endsWith("/GetTeams")) {
        if (token !== `Bearer ${first}`) return Response.json({ teams: [] })
        pending = true
        await gate.promise
        return Response.json({ teams: [{ id: 111 }] })
      }
      tokens.push(token)
      return Response.json(usage)
    }) as typeof fetch
    try {
      const slow = h.handlers().get({}, { signal: new AbortController().signal })
      await until(() => pending)
      if (end === "switch") {
        h.token = jwt("auth0|user-b")
        service.credentialChanged()
        await until(() => h.emitted.at(-1)?.snapshot != null)
      } else if (end === "hide") {
        await h.handlers().setEnabled({ enabled: false }, { signal: new AbortController().signal })
      } else {
        await service.dispose()
      }
      gate.resolve()
      expect(await slow).toEqual(end === "dispose" ? { snapshot: null } : h.emitted.at(-1))
      expect(tokens).toEqual(end === "switch" ? Array(3).fill(`Bearer ${h.token}`) : [])
    } finally {
      gate.resolve()
      if (!h.disposed) await service.dispose()
    }
  })

  it("asks for a connection when there is no Cursor login", async () => {
    serveDashboard()
    const h = harness()
    h.token = undefined
    await registerCursorUsage(h.ctx, { cacheRoot: await root() })
    expect(await h.handlers().get({}, { signal: new AbortController().signal }))
      .toEqual({ snapshot: null, error: "Connect Grok Build to see its usage" })
  })

  it("reports a login that cannot be loaded", async () => {
    const calls = serveDashboard()
    const h = harness()
    h.loadFailure = new Error("keychain locked")
    await registerCursorUsage(h.ctx, { cacheRoot: await root() })
    const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
    expect(state.snapshot).toBeNull()
    expect(state.error).toContain("keychain locked")
    expect(calls).toHaveLength(0)
  })

  it("keeps serving when a changed event cannot be sent", async () => {
    const calls = serveDashboard()
    const h = harness()
    h.emitFailure = new Error("event stream closed")
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    await h.handlers().get({}, { signal: new AbortController().signal })
    now += 31_000
    service.executionEnded("s")
    await until(() => h.failedEmission?.snapshot?.fetchedAt === now)
    expect(calls).toHaveLength(6)
    expect(h.emitted).toHaveLength(0)
    const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
    expect(state.snapshot).not.toBeNull()
    await service.dispose()
  })

  it("renews a rejected token once", async () => {
    let call = 0
    const calls = serveDashboard(() => (++call <= 3 ? 401 : 200))
    const h = harness()
    await registerCursorUsage(h.ctx, { cacheRoot: await root() })
    const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
    expect(state.error).toBeUndefined()
    expect(state.snapshot).not.toBeNull()
    expect(calls).toHaveLength(6)
  })

  it("rechecks the selection when renewal restores a rejected membership lookup", async () => {
    const h = harness()
    const first = h.token!
    const provider = { get: async () => ({ data: { headers: { "x-cursor-team-id": "111" } } }) }
    const scopes: (string | null)[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      if (headers.get("authorization") === `Bearer ${first}`) {
        h.token = first + "-renewed"
        return new Response("expired", { status: 401 })
      }
      if (String(input).endsWith("/GetTeams")) return Response.json({ teams: [{ id: 111 }] })
      scopes.push(headers.get("x-cursor-team-id"))
      return Response.json(usage)
    }) as typeof fetch
    const cacheRoot = await root()
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot }))!
    try {
      const result = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
      expect(result.snapshot?.lanes[0]?.usedPercent).toBe(50)
      expect(scopes).toEqual(["111", "111", "111"])
      expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual([usageAccountKey(first, 111).key + ".json"])
    } finally {
      await service.dispose()
    }
  })

  it("reads the new account again when a renewal finds the login switched", async () => {
    const h = harness()
    const first = h.token!
    const second = jwt("auth0|user-b")
    const calls = serveDashboard(() => {
      if (calls.at(-1)!.token !== `Bearer ${first}`) return 200
      h.token = second
      return 401
    })
    const cacheRoot = await root()
    await registerCursorUsage(h.ctx, { cacheRoot })
    const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
    expect(state.error).toBeUndefined()
    expect(state.snapshot).not.toBeNull()
    expect(calls.slice(-3).map((call) => call.token)).toEqual(Array(3).fill(`Bearer ${second}`))
    // Only the second account's usage is stored, under its own key.
    expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual([`${usageAccountKey(second).key}.json`])
  })

  it("reads again when another package copy's shared read found the login switched", async () => {
    const calls = serveDashboard()
    const h = harness()
    const token = h.token!
    // Another Location's copy started this read; its error has that copy's class.
    class OtherCopyAccountChanged extends Error {
      readonly code = "cursor_usage_account_changed"
    }
    const shared = processShared("usage-limits.v2", () => ({
      records: new Map(),
      inflight: new Map<string, Promise<unknown>>(),
      watchers: new Map(),
    }))
    const { key } = usageAccountKey(token)
    let fail!: () => void
    const pending = new Promise<never>((_, reject) => {
      fail = () => {
        shared.inflight.delete(key)
        reject(new OtherCopyAccountChanged("The Cursor login changed to another account"))
      }
    })
    shared.inflight.set(key, pending)
    await registerCursorUsage(h.ctx, { cacheRoot: await root() })
    const reading = h.handlers().get({}, { signal: new AbortController().signal })
    await settle()
    // The read joined the other copy's instead of fetching.
    expect(calls).toHaveLength(0)
    fail()
    const state = await reading as UsageState
    expect(state.error).toBeUndefined()
    expect(state.snapshot).not.toBeNull()
    expect(calls.map((call) => call.token)).toEqual(Array(3).fill(`Bearer ${token}`))
  })

  it("never shows the previous account's usage from a read the switch overtook", async () => {
    const h = harness()
    const first = h.token!
    const second = jwt("auth0|user-b")
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let hold = false
    const tokens: (string | null)[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const token = new Headers(init?.headers).get("authorization")
      tokens.push(token)
      if (hold && token === `Bearer ${first}`) await gate
      const includedSpend = token === `Bearer ${first}` ? 500 : 900
      return Response.json(url.endsWith("/GetPlanInfo")
        ? { planInfo: { planName: "Pro" } }
        : { ...usage, planUsage: { includedSpend, limit: 1000 } })
    }) as typeof fetch
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    const used = (state: UsageState | undefined) => state?.snapshot?.lanes.find((lane) => lane.id === "total")?.usedPercent
    expect(used(await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState)).toBe(50)

    // A turn ends: its refresh for the first account is slow.
    now += 31_000
    hold = true
    service.executionEnded("s")
    await until(() => tokens.length === 6)
    // The login switches meanwhile; the second account's usage is shown.
    const switched = h.emitted.length
    h.token = second
    service.credentialChanged()
    const shown = () => h.emitted.slice(switched).map(used)
    await until(() => shown().at(-1) === 90)

    // The slow read ends: it is read again for the second account, never shown as the first's.
    const before = shown().length
    release()
    await until(() => shown().length > before)
    expect(new Set(shown())).toEqual(new Set([90]))
    await service.dispose()
  })

  for (const result of ["error", "usage"] as const) it(`drops the old login's ${result} if the last display check spans a switch`, async () => {
    const h = harness()
    const first = h.token
    let fetched = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const previous = new Headers(init?.headers).get("authorization") === `Bearer ${first}`
      if (previous) fetched = true
      return Response.json(String(input).endsWith("/GetPlanInfo") ? { planInfo: { planName: "Pro" } }
        : { ...usage, planUsage: { includedSpend: previous ? 500 : 900, limit: 1000 } })
    }) as typeof fetch
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    const gate = Promise.withResolvers<void>()
    const check = ui.usageUiEnabled
    const display = spyOn(ui, "usageUiEnabled")
    let held = false
    try {
      h.beforeResolve = async () => {
        delete h.beforeResolve
        display.mockImplementation(async options => {
          if (!held && (result === "error" || fetched)) {
            held = true
            await gate.promise
          }
          return check(options)
        })
        if (result === "error") throw new Error("old login")
      }
      const slow = h.handlers().get({}, { signal: new AbortController().signal })
      await until(() => held)
      h.token = jwt("auth0|user-b")
      service.credentialChanged()
      await until(() => h.emitted.at(-1)?.snapshot?.lanes[0]?.usedPercent === 90)
      gate.resolve()
      expect(await slow).toEqual(h.emitted.at(-1))
    } finally {
      gate.resolve()
      display.mockRestore()
      await service.dispose()
    }
  }, 15_000)

  it("does not make concurrent disconnected reads supersede each other", async () => {
    const h = harness()
    h.token = undefined
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    try {
      const answers = await Promise.all(Array.from({ length: 6 }, () => h.handlers().get({}, { signal: new AbortController().signal })))
      for (const answer of answers) expect(answer).toEqual({ snapshot: null, error: "Connect Grok Build to see its usage" })
    } finally { await service.dispose() }
  })

  it("stops after one retry if the replacement display check also loses its login", async () => {
    const h = harness()
    serveDashboard()
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    const check = ui.usageUiEnabled
    const display = spyOn(ui, "usageUiEnabled")
    const get = () => h.handlers().get({}, { signal: new AbortController().signal })
    const hold = (gate: Promise<void>) => {
      const started = Promise.withResolvers<void>()
      h.beforeResolve = async () => {
        delete h.beforeResolve
        display.mockImplementationOnce(async files => {
          started.resolve()
          await gate
          return check(files)
        })
        throw new Error("lookup interrupted")
      }
      return started.promise
    }
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    try {
      const waiting = hold(first.promise)
      const slow = get()
      await waiting
      h.token = jwt("auth0|user-b")
      await get()
      const retrying = hold(second.promise)
      first.resolve()
      await retrying
      h.token = jwt("auth0|user-c")
      await get()
      second.resolve()
      await expect(slow).rejects.toThrow("changed to another account")
    } finally {
      first.resolve()
      second.resolve()
      display.mockRestore()
      await service.dispose()
    }
  })

  for (const end of ["hide", "dispose"] as const) it(`starts no fetch if a login lookup outlasts ${end}`, async () => {
    const h = harness()
    const cacheRoot = await root()
    const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
    const calls = serveDashboard()
    const gate = Promise.withResolvers<void>()
    h.beforeResolve = async () => { delete h.beforeResolve; await gate.promise }
    try {
      const slow = h.handlers().get({}, { signal: new AbortController().signal })
      await until(() => !h.beforeResolve)
      if (end === "dispose") await service.dispose()
      else await ui.setUsageUiEnabled(false, { cacheRoot })
      gate.resolve()
      expect(await slow).toEqual(end === "dispose" ? { snapshot: null } : { snapshot: null, disabled: true })
      expect(calls).toHaveLength(0)
    } finally {
      gate.resolve()
      if (!h.disposed) await service.dispose()
    }
  })

  it("a lookup that resolves the previous login after a switch does not reclaim the watch", async () => {
    const h = harness()
    const first = h.token!
    const second = jwt("auth0|user-b")
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get("authorization")
      const includedSpend = token === `Bearer ${first}` ? 500 : 900
      return Response.json(String(input).endsWith("/GetPlanInfo")
        ? { planInfo: { planName: "Pro" } }
        : { ...usage, planUsage: { includedSpend, limit: 1000 } })
    }) as typeof fetch
    let releaseLookup!: () => void
    const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve })
    let holdLookup = false
    const resolve = h.ctx.integration.connection.resolve
    ;(h.ctx.integration.connection as { resolve: typeof resolve }).resolve = async (...args) => {
      if (holdLookup) {
        holdLookup = false
        const stale = { type: "key", key: first }
        await lookupGate
        return stale as Awaited<ReturnType<typeof resolve>>
      }
      return resolve(...args)
    }
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    const used = (state: UsageState | undefined) => state?.snapshot?.lanes.find((lane) => lane.id === "total")?.usedPercent
    const get = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    expect(used(await get())).toBe(50)

    now += 31_000
    holdLookup = true
    const slow = get()
    await until(() => !holdLookup)
    h.token = second
    const switched = h.emitted.length
    service.credentialChanged()
    await until(() => h.emitted.length > switched)
    expect(used(h.emitted.at(-1))).toBe(90)
    releaseLookup()
    expect(used(await slow)).toBe(90)
    await settle()
    expect(h.emitted.slice(switched).map(used).filter((value) => value !== 90)).toEqual([])
    await service.dispose()
  })

  it("stops watching once no client has read for a whole consumer window", async () => {
    serveDashboard()
    const h = harness()
    const cacheRoot = await root()
    const file = path.join(cacheRoot, USAGE_CACHE_DIR, `${usageAccountKey(h.token!).key}.json`)
    let now = Date.now()
    const service = (await registerCursorUsage(h.ctx, { cacheRoot, now: () => now }))!
    const snapshot = (await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState).snapshot!
    now += 11 * 60_000
    // A login change while nobody watches also drops the old account's watch.
    service.credentialChanged()
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ version: 1, updatedAt: now, snapshot: { ...snapshot, fetchedAt: now } }))
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(h.emitted).toHaveLength(0)
    await service.dispose()
  }, 15_000)

  it("reads nothing more for a read that ends after disposal", async () => {
    const h = harness()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      await gate
      return Response.json(String(input).endsWith("/GetPlanInfo") ? { planInfo: { planName: "Pro" } } : usage)
    }) as typeof fetch
    let lookups = 0
    const active = h.ctx.integration.connection.active
    ;(h.ctx.integration.connection as { active: typeof active }).active = (...args) => {
      lookups++
      return active(...args)
    }
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    const reading = h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    await settle()
    expect(lookups).toBe(1)
    await service.dispose()
    release()
    expect((await reading).snapshot).not.toBeNull()
    expect(lookups).toBe(1)
  })

  it("stops following the last account's usage once Cursor is disconnected", async () => {
    serveDashboard()
    const h = harness()
    const cacheRoot = await root()
    const file = path.join(cacheRoot, USAGE_CACHE_DIR, `${usageAccountKey(h.token!).key}.json`)
    const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
    const get = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    const snapshot = (await get()).snapshot!
    const write = (updatedAt: number) =>
      writeFile(file, JSON.stringify({ version: 1, updatedAt, snapshot: { ...snapshot, fetchedAt: updatedAt } }))
    await mkdir(path.dirname(file), { recursive: true })
    await write(Date.now() + 60_000)
    const deadline = Date.now() + 8_000
    while (h.emitted.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.emitted).toHaveLength(1)

    h.token = undefined
    expect(await get()).toEqual({ snapshot: null, error: "Connect Grok Build to see its usage" })
    await write(Date.now() + 120_000)
    // Past the watch's 2 s re-read.
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(h.emitted).toHaveLength(1)
    await service.dispose()
  }, 15_000)

  it("refreshes after a Cursor turn only while a client watches", async () => {
    const calls = serveDashboard()
    const h = harness()
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    try {
      service.executionEnded("s")
      service.credentialChanged()
      await settle()
      expect(calls).toHaveLength(0)
      expect(h.emitted).toHaveLength(0)

      await h.handlers().get({}, { signal: new AbortController().signal })
      expect(calls).toHaveLength(3)
      now += 31_000
      const refreshedAt = now
      service.executionEnded("s")
      // A file notification from the first read can precede the new response.
      await until(() => h.emitted.at(-1)?.snapshot?.fetchedAt === refreshedAt)
      expect(calls).toHaveLength(6)
      expect(h.emitted.at(-1)?.snapshot?.fetchedAt).toBe(refreshedAt)

      h.provider = "anthropic"
      now += 31_000
      service.executionEnded("s")
      await settle()
      expect(calls).toHaveLength(6)

      const emitted = h.emitted.length
      service.credentialChanged()
      await until(() => h.emitted.length > emitted)
      expect(h.emitted.at(-1)?.snapshot?.fetchedAt).toBe(refreshedAt)

      now += 11 * 60_000
      h.provider = "cursor"
      service.executionEnded("s")
      await settle()
      expect(calls).toHaveLength(6)
    } finally {
      await service.dispose()
    }
  }, 25_000)
})
