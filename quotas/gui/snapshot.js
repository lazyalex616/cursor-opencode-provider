// The service normally pushes a replacement at expiry. A disconnected window
// still needs to hide the old number, including in the collapsed summary.
function snapshots(now, delay, notify) {
  let latest, alarm = Infinity, disposed = false
  const past = (c, at) => c.validUntil <= at || c.validFrom > at
  function watch(view) {
    latest = view
    const at = now()
    const next = Math.min(...(view?.providers || []).map(c => c.validUntil).filter(t => Number.isFinite(t) && t > at))
    // Reuse an earlier alarm when newer observations extend the deadline.
    if (disposed || next >= alarm) return
    alarm = next
    delay(Math.min(2147483647, next - at), () => {
      if (disposed || alarm !== next) return
      alarm = Infinity
      if (latest?.providers?.some(c => past(c, now()))) notify()
      watch(latest)
    })
  }
  function localized(raw, locale) {
    const view = raw?.[locale] || raw
    const at = now()
    if (!view?.providers?.some(c => past(c, at))) return view
    const summary = [...(view.summary || [])]
    const providers = view.providers.map((card, i) => {
      if (!past(card, at)) return card
      if (summary[2 * i + 1]) summary[2 * i + 1] = { text: "-", tone: "muted" }
      const {key,title,accounts} = card
      return {key, title, accounts, status: "error", message: locale === "zh" ? "余额暂不可用" : "Balance unavailable"}
    })
    return {...view, providers, summary}
  }
  return {watch, localized, dispose() { disposed = true; latest = null }}
}

// Both clients consume the same RPC snapshots and push events. A service
// restart resets both counters. Ignore replays from the retired boot, but
// allow a fresh, unopposed view request to reattach to an earlier server.
function channel({ read, view, list, offline }) {
  const rows = new Map(), retired = new Set()
  let latest, boot, disposed = false
  function acceptView(next, direct = false) {
    if (disposed || !next?.boot || (!direct && retired.has(next.boot))) return
    const restart = boot && boot !== next.boot
    if (restart) {
      retired.add(boot)
      retired.delete(next.boot)
      rows.clear()
    } else if (latest && next.seq < latest.seq) return
    boot = next.boot
    latest = next
    view(next, !!restart)
  }
  function acceptList(next) {
    if (disposed || !next?.provider || !next.boot || (boot && boot !== next.boot)) return
    boot = next.boot
    if (next.version < rows.get(next.provider)?.version) return
    rows.set(next.provider, next)
    list(next)
    return true
  }
  async function loadView(method = "view") {
    if (disposed) return
    const before = latest
    try {
      const next = await read(method)
      if (latest === before || next?.boot === latest?.boot) acceptView(next, latest === before)
    } catch {
      if (!disposed && latest === before) offline()
    }
  }
  async function loadList(provider, fetch, failed) {
    if (disposed) return false
    const started = boot, before = rows.get(provider)
    try {
      const next = await fetch()
      if (next?.ok === false) throw next
      if (disposed || next?.provider !== provider || !next.boot || (boot && boot !== next.boot)) return false
      acceptList(next)
      return true
    } catch (error) {
      if (disposed || (started && started !== boot)) return false
      if (before !== rows.get(provider)) return true
      failed(error)
      return false
    }
  }
  // Shared adapters broadcast from one project on behalf of the whole server.
  // For project-specific views only the current RPC may confirm a new reader.
  let confirming = false
  function eventData(event, directory, spawn) {
    const data = event?.data?.boot ? event.data : event?.data?.data
    if (disposed || !data?.boot) return
    if (!data.locationScoped && !latest?.locationScoped) return data
    const folder = event.directory ?? event.location?.directory
    if (!directory || !folder) return boot === data.boot ? data : undefined
    if (directory !== folder) return
    if (!boot || boot === data.boot) return data
    if (!confirming) {
      confirming = true
      spawn(async () => {
        try { await loadView() } finally { confirming = false }
      })
    }
  }
  return { eventData, acceptView, acceptList, loadView, loadList, getList: provider => rows.get(provider), dispose() { disposed = true } }
}

export { snapshots, channel }
