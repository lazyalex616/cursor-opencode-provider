/**
 * Serves the Cursor account's usage through the `cursor.usage` RPC.
 *
 * Every Location's setup registers its own handler and watch over the shared
 * cache (`usage-cache.ts`), so a fetch by any session, Location or process
 * reaches every client through `changed`. Like Cursor IDE, nothing refreshes
 * while no client is watching: a turn end refreshes only after a client read
 * within the last ten minutes, and only for a session on a Cursor model.
 * While the display is off (`usage-ui.ts`) it reads no login and fetches nothing.
 */

import { CursorAuthError, isRejectedCredentialError } from "../errors.js"
import { errorMessage, trace } from "../debug.js"
import { cursorApiBaseURL, cursorWebsiteURL } from "../plugin-core.js"
import { isGrokBuildProvider } from "../shared.js"
import {
  readUsage,
  usageAccountKey,
  UsageAccountChangedError,
  isUsageAccountChanged,
  USAGE_FRESH_MS,
  USAGE_REFRESH_MS,
  watchUsage,
  watchUsageDirectory,
  type UsageState,
} from "../usage-cache.js"
import { confirmUsageTeam, fetchCursorUsage, usageTeamId } from "../usage-fetch.js"
import { setUsageUiEnabled, usageUiEnabled } from "../usage-ui.js"
import { requireCursorAccessToken } from "./integration.js"
import type { PluginContext, RpcRegistration } from "./types.js"
import { cursorUsageRpc } from "./usage-rpc.js"

const CONSUMER_WINDOW_MS = 10 * 60_000

type UsageProvider = Pick<PluginContext["provider"], "get">

/** Prefer the current provider, but a registered provider can have no selection yet. */
async function configuredTeam(provider: UsageProvider | undefined): Promise<number | undefined> {
  if (!provider) return undefined
  const field = "x-cursor-team-id"
  for (const providerID of ["grokbuild", "cursor"]) {
    try {
      const { data } = await provider.get({ providerID })
      const headers = data.headers as Record<string, string> | Pick<Headers, "get"> | undefined
      const values = typeof headers?.get === "function"
        ? [headers.get(field)].filter(value => value != null)
        : Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() === field).map(([, value]) => value)
      if (!values.length) continue
      return values.length === 1 && typeof values[0] === "string" ? usageTeamId(values[0].trim()) : undefined
    } catch {
      // A host may have only one of the two registrations.
    }
  }
  return undefined
}

/** Read per fetch, like the login's: the environment names the hosts. */
function endpoints() {
  return { apiBaseURL: cursorApiBaseURL(), websiteBaseURL: cursorWebsiteURL() }
}

export interface CursorUsageService {
  /** A session's execution ended; refreshes usage for a Cursor session while a client watches. */
  readonly executionEnded: (sessionID: string) => void
  /** The Cursor credential changed; clients receive the new account's usage. */
  readonly credentialChanged: () => void
  readonly dispose: () => Promise<void>
}

export async function registerCursorUsage(
  ctx: Pick<PluginContext, "rpc" | "integration" | "session"> & { readonly provider?: UsageProvider },
  options: { readonly now?: () => number; readonly cacheRoot?: string } = {},
): Promise<CursorUsageService | undefined> {
  const rpc = ctx.rpc
  if (!rpc) return undefined
  const now = options.now ?? Date.now
  let disposed = false
  let lastReadAt = Number.NEGATIVE_INFINITY
  // undefined during a switch, null once a lookup confirms a disconnect.
  let watching: { readonly key: string; readonly stop: () => void } | null | undefined
  /** Bumped whenever the followed account changes; a read that ends after a bump is stale. */
  let generation = 0
  // Returning to A while B is still checking membership keeps A's watch
  // and generation. Remember which lookup confirmed it most recently.
  let lookup = 0
  let confirmed = 0
  /** Bumped synchronously on every credential change, before any lookup can resolve. */
  let connection = 0
  let expiry: ReturnType<typeof setTimeout> | undefined
  let registration: RpcRegistration<typeof cursorUsageRpc> | undefined
  const files = options.cacheRoot ? { cacheRoot: options.cacheRoot } : {}
  /** The display switch as clients last heard it. */
  let enabled = true
  let stopSwitch: (() => void) | undefined

  const emit = (state: UsageState) => {
    // While the display is off, usage read or stored meanwhile would turn it back on.
    if (disposed || !registration || (!enabled && !state.disabled)) return
    void registration.events.emit("changed", { ...state }).catch((error: unknown) => {
      trace(`opencode2 usage: changed event failed: ${errorMessage(error)}`)
    })
  }

  const watched = () => !disposed && now() - lastReadAt <= CONSUMER_WINDOW_MS

  // An in-flight lookup and its result belong to one subject and selection.
  let selection: { key: string; at: number; result: Promise<number | undefined> } | undefined
  const selectTeam = (token: string, requested: number, maxAgeMs: number) => {
    const key = usageAccountKey(token, requested).key
    if (selection?.key === key && now() - selection.at < maxAgeMs) return selection.result
    selection = { key, at: now(), result: confirmUsageTeam(token, requested, cursorApiBaseURL()) }
    return selection.result
  }

  /** Replace the watch on a switch of either the account or its selected scope. */
  const follow = (token: string, teamId: number | undefined) => {
    const { key } = usageAccountKey(token, teamId)
    if (disposed || watching?.key === key) return
    unfollow()
    // A report the previous account's watch delivers after this is dropped.
    const stop: () => void = watchUsage(token, (state) => {
      if (watching?.stop !== stop) return
      // Nobody has read for a whole consumer window: stop watching until the next read.
      if (!watched()) return unfollow()
      emit(state)
    }, { ...files, now, teamId })
    watching = { key, stop }
  }

  const unfollow = () => {
    watching?.stop()
    watching = undefined
    generation++
  }

  /** The watch ends with the consumer window; the next read starts it again. */
  const renewExpiry = () => {
    if (expiry) clearTimeout(expiry)
    expiry = setTimeout(() => {
      expiry = undefined
      if (!watched()) {
        selection = undefined
        unfollow()
        stopSwitch?.()
        stopSwitch = undefined
      }
    }, CONSUMER_WINDOW_MS + 1_000)
    ;(expiry as unknown as { unref?: () => void }).unref?.()
  }

  /**
   * The active account's usage. A read the login switch overtook (its fetch's
   * renewal found another account, a credential change arrived during its
   * lookup, or another read followed one meanwhile) is read again for the
   * current account; `restarted`: once already.
   */
  const read = async (maxAgeMs: number, ignoreBackoff = false, restarted = false): Promise<UsageState> => {
    if (!enabled || disposed) return { snapshot: null, disabled: true }
    const order = ++lookup
    const started = connection
    const beforeLookup = generation
    const overtaken = () => connection !== started && !disposed
    const retry = () => {
      if (restarted || disposed) throw new UsageAccountChangedError()
      return read(maxAgeMs, ignoreBackoff, true)
    }
    // The display check itself can span a switch. Recheck both the connection
    // and the account/scope after it, including when returning a login error.
    const finish = async (account: number, state: UsageState): Promise<UsageState> => {
      if (disposed) return state
      if (!(await usageUiEnabled(files))) return off()
      if (disposed) return state
      if (!enabled) return { snapshot: null, disabled: true }
      return account === generation && !overtaken() ? state : retry()
    }
    let token: string
    try {
      token = await requireCursorAccessToken(ctx.integration)
    } catch (error) {
      if (disposed) return { snapshot: null }
      // A failed lookup of the previous login says nothing about the current one.
      const disconnected = error instanceof CursorAuthError && error.code === "no_credential"
      if (overtaken() || ((beforeLookup !== generation || order < confirmed) && !(disconnected && watching === null))) return retry()
      if (disconnected) {
        // No account: another process's writes to the last one's usage are not news.
        if (watching !== null) {
          unfollow()
          watching = null
        }
        confirmed = Math.max(confirmed, order)
        return finish(generation, { snapshot: null, error: "Connect Grok Build to see its usage" })
      }
      return finish(generation, { snapshot: null, error: errorMessage(error) })
    }
    if (disposed) return { snapshot: null }
    const requested = await configuredTeam(ctx.provider)
    if (disposed) return { snapshot: null }
    if (overtaken()) return retry()
    if (!enabled || !(await usageUiEnabled(files))) return off()
    if (disposed) return { snapshot: null }
    if (overtaken()) return retry()
    let teamId: number | undefined
    if (requested !== undefined) {
      teamId = await selectTeam(token, requested, maxAgeMs)
      if (disposed) return { snapshot: null }
      if (!enabled || !(await usageUiEnabled(files))) return off()
      if (disposed) return { snapshot: null }
      if (overtaken()) return retry()
    }
    // A lookup that resolved the previous login or selection must not reclaim the watch.
    if ((beforeLookup !== generation || order < confirmed) && watching?.key !== usageAccountKey(token, teamId).key) return retry()
    confirmed = Math.max(confirmed, order)
    follow(token, teamId)
    const account = generation
    const checkAccount = () => {
      if (account !== generation || !enabled || overtaken()) throw new UsageAccountChangedError()
    }
    let state: UsageState
    try {
      state = await readUsage(token, {
        teamId,
        maxAgeMs,
        ignoreBackoff,
        now,
        ...files,
        fetch: async (current) => {
          checkAccount()
          try {
            return await fetchCursorUsage(current, { ...endpoints(), now, teamId })
          } catch (error) {
            // A rejected token is renewed once, like a Run's (`callCredential`).
            if (!isRejectedCredentialError(error)) throw error
            checkAccount()
            let renewed: string
            try {
              renewed = await requireCursorAccessToken(ctx.integration, { forceRefresh: true })
            } finally {
              checkAccount()
            }
            // The active login may now be another account, whose usage is not this one's.
            if (usageAccountKey(renewed).key !== usageAccountKey(current).key) throw new UsageAccountChangedError()
            if (requested !== undefined) {
              // The expired credential may have failed the membership check as well.
              selection = undefined
              const renewedTeam = await selectTeam(renewed, requested, maxAgeMs)
              checkAccount()
              if (renewedTeam !== teamId) throw new UsageAccountChangedError()
            }
            return fetchCursorUsage(renewed, { ...endpoints(), now, teamId })
          }
        },
      })
    } catch (error) {
      if (!isUsageAccountChanged(error)) throw error
      if (disposed) return { snapshot: null }
      return retry()
    }
    return finish(account, state)
  }

  const off = (): UsageState => {
    enabled = false
    unfollow()
    return { snapshot: null, disabled: true }
  }

  /** The usage clients get: `disabled` while the display is off. */
  const serve = async (maxAgeMs: number, ignoreBackoff = false): Promise<UsageState> => {
    // Another Location or process can turn the display off or on.
    if (disposed) return { snapshot: null }
    stopSwitch ??= watchUsageDirectory(followSwitch, files)
    if (!(await usageUiEnabled(files))) return off()
    if (disposed) return { snapshot: null }
    enabled = true
    return read(maxAgeMs, ignoreBackoff)
  }

  const followSwitch = async () => {
    if (await usageUiEnabled(files) === enabled || !watched()) return
    // Not awaited: a fetch must not hold back the directory's other listeners.
    void serve(USAGE_REFRESH_MS)
      .then(emit)
      .catch((error: unknown) => trace(`opencode2 usage: display switch failed: ${errorMessage(error)}`))
  }

  registration = await rpc.register(cursorUsageRpc, {
    get: async (input: { readonly refresh?: boolean } | undefined) => {
      lastReadAt = now()
      renewExpiry()
      const refresh = input?.refresh === true
      return serve(refresh ? USAGE_FRESH_MS : USAGE_REFRESH_MS, refresh)
    },
    setEnabled: async (input: { readonly enabled: boolean; readonly ifUnset?: boolean }) => {
      lastReadAt = now()
      renewExpiry()
      const written = await setUsageUiEnabled(input.enabled, { ...files, ...(input.ifUnset ? { ifUnset: true } : {}) })
      const state = await serve(USAGE_REFRESH_MS)
      if (written) emit(state)
      return state
    },
  })

  return {
    executionEnded: (sessionID) => {
      if (!watched()) return
      void ctx.session.get({ sessionID })
        .then(async (info) => {
          if (!isGrokBuildProvider(info.model?.providerID)) return
          emit(await serve(USAGE_FRESH_MS))
        })
        .catch((error: unknown) => trace(`opencode2 usage: turn-end refresh failed: ${errorMessage(error)}`))
    },
    credentialChanged: () => {
      connection++
      selection = undefined
      // The old watch must stop before the new login's membership lookup yields.
      unfollow()
      if (!watched()) return
      void serve(USAGE_REFRESH_MS)
        .then(emit)
        .catch((error: unknown) => trace(`opencode2 usage: account refresh failed: ${errorMessage(error)}`))
    },
    dispose: async () => {
      disposed = true
      selection = undefined
      if (expiry) clearTimeout(expiry)
      unfollow()
      stopSwitch?.()
      await registration?.dispose()
    },
  }
}
