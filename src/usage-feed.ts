/**
 * The OpenCode 2.x TUI reads the server plugin's `cursor.usage` RPC once
 * for its sidebar and footer. The server shares its cache across clients.
 */

import { createSignal } from "solid-js"
import type { UsageState } from "./usage-cache.js"

/** Solid's accessor shape; declared here so the published types need no `solid-js`. */
export type Accessor<T> = () => T

/** The server refreshes a watched snapshot after five minutes (`USAGE_REFRESH_MS`). */
export const USAGE_POLL_MS = 5 * 60_000
/** Relative reset times and the pace move with the clock. */
export const USAGE_CLOCK_MS = 30_000
/**
 * A client can start before the server plugin registers `cursor.usage` (the
 * call then fails), so first answers are retried with a growing delay.
 */
const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

/** The TUI's `client.rpc(cursorUsageRpc)` interface. */
export interface UsageClient {
  readonly get: (input: { readonly refresh?: boolean }) => Promise<unknown>
  readonly events: {
    readonly on: (name: "changed", handler: (event: { readonly data?: unknown }) => void) => () => void
  }
}

export interface UsageFeed {
  readonly state: Accessor<UsageState>
  /** The server answered once: a host without the server plugin shows nothing. */
  readonly reached: Accessor<boolean>
  /** The clock the relative times read, ticking every `USAGE_CLOCK_MS`. */
  readonly now: Accessor<number>
  /** Reads the state; `refresh` asks the server to refetch unless its data is under 30 s old. */
  readonly load: (refresh?: boolean) => void
  /** Restarts the clock after the display was turned back on, and reads. */
  readonly resume: () => void
  readonly dispose: () => void
}

function usageState(value: unknown): UsageState | undefined {
  if (!value || typeof value !== "object" || !("snapshot" in value)) return undefined
  return value as UsageState
}

/** The client rejects with an `Error` or a plain `{ type, message }` RPC failure. */
function errorText(error: unknown): string {
  const message = (error as { readonly message?: unknown } | null)?.message
  return typeof message === "string" ? message : String(error)
}

/**
 * Reads now, then every `USAGE_POLL_MS` while `enabled`, and follows the
 * `changed` event once the RPC answered (before the server registers it, the
 * client's event stream can end for good). Each TUI setup owns one client.
 */
export function createUsageFeed(client: UsageClient, enabled: Accessor<boolean>): UsageFeed {
  const [state, setState] = createSignal<UsageState>({ snapshot: null })
  const [reached, setReached] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  let loading = false
  let loadedAt = Number.NEGATIVE_INFINITY
  let retryDelay = FIRST_RETRY_MS
  let retry: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  let disposed = false
  /** Counts pushed `changed` events; a read that started before the latest one is older than it. */
  let pushes = 0

  const apply = (value: unknown) => {
    const next = usageState(value)
    if (!next) return false
    setState(next)
    setReached(true)
    return true
  }

  const push = (value: unknown) => {
    if (usageState(value)) pushes++
    apply(value)
  }

  const scheduleRetry = () => {
    if (retry || disposed || reached()) return
    retry = setTimeout(() => {
      retry = undefined
      load()
    }, retryDelay)
    ;(retry as unknown as { unref?: () => void }).unref?.()
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS)
  }

  const load = (refresh = false) => {
    if (loading || disposed || !enabled()) return
    loading = true
    loadedAt = Date.now()
    const seen = pushes
    void client.get(refresh ? { refresh: true } : {})
      .then((value) => {
        if (disposed) return
        // A push that arrived meanwhile is newer than this answer (and may be another account's).
        if (pushes !== seen) {
          if (usageState(value)) setReached(true)
        } else if (!apply(value)) return
        retryDelay = FIRST_RETRY_MS
        // Applying the state can synchronously dispose the reactive owner.
        if (!disposed) unsubscribe ??= client.events.on("changed", (event) => { push(event.data) })
      })
      .catch((error: unknown) => {
        if (disposed || pushes !== seen) return
        if (reached()) setState({ ...state(), error: errorText(error) })
      })
      .finally(() => {
        loading = false
        scheduleRetry()
      })
  }

  const clock = setInterval(() => {
    if (!enabled()) return
    setNow(Date.now())
    if (Date.now() - loadedAt >= USAGE_POLL_MS) load()
  }, USAGE_CLOCK_MS)
  ;(clock as unknown as { unref?: () => void }).unref?.()

  load()

  return {
    state,
    reached,
    now,
    load,
    resume: () => {
      setNow(Date.now())
      load()
    },
    dispose: () => {
      disposed = true
      clearInterval(clock)
      if (retry) clearTimeout(retry)
      unsubscribe?.()
      unsubscribe = undefined
    },
  }
}
