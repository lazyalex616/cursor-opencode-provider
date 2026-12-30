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

// Only the view RPC identifies the reader for this window. A replacement
// starts both counters over, so compare versions only within a single boot.
function channel({ read, view, list, offline }) {
  const rows = new Map(), retired = new Set(), early = new Map()
  let latest, boot, reading, issued = 0, confirmed = 0, disposed = false
  function acceptView(next, restart = false, opening) {
    if (disposed || !boot || next?.boot !== boot || (latest && next.seq < latest.seq)) return
    latest = next
    view(next, restart, opening)
  }
  function acceptList(next) {
    if (disposed || !boot || !next?.provider || next.boot !== boot) return
    if (next.version < rows.get(next.provider)?.version) return
    rows.set(next.provider, next)
    list(next)
    return true
  }
  function loadView(method = "view", opening) {
    if (disposed) return
    const id = ++issued
    reading = receive(method, id, opening)
    return reading
  }
  async function receive(method, id, opening) {
    const before = latest
    const known = new Set(early.keys())
    try {
      let next
      try {
        next = await read(method)
      } catch (error) {
        if (!early.size) throw error
      }
      // A reader can change again during confirmation. Recheck once using
      // a plain view, never replay the user's refresh or account action.
      const changedAgain = (boot || !early.has(next?.boot)) &&
        [...early.keys()].some(key => key !== next?.boot && !known.has(key))
      if (!disposed && id === issued && early.size && (!next?.boot || changedAgain)) {
        next = await read("view")
      }
      if (disposed || id < confirmed) return
      if (!next?.boot) throw new Error("Missing quota reader")
      confirmed = id
      const restart = !!boot && boot !== next.boot
      if (restart) {
        retired.add(boot)
        retired.delete(next.boot)
        rows.clear()
        latest = undefined
      }
      boot = next.boot
      const pending = early.get(boot)
      acceptView(pending?.view?.seq > next.seq ? pending.view : next, restart,
        opening?.boot === boot ? opening.provider : undefined)
      if (pending) for (const row of pending.rows.values()) acceptList(row)
    } catch {
      if (!disposed && id === issued && latest === before) offline()
    } finally {
      if (id === issued) {
        reading = undefined
        early.clear()
      }
    }
  }
  async function loadList(provider, fetch, failed) {
    if (disposed) return false
    const started = boot, before = rows.get(provider)
    try {
      if (!boot) await (reading || loadView())
      if (disposed) return false
      if (!boot) throw new Error("Missing quota reader")
      const next = await fetch()
      if (next?.ok === false) throw next
      if (disposed || next?.provider !== provider || !next.boot) return false
      if (boot !== next.boot) {
        if ((started && started !== boot) || retired.has(next.boot)) return false
        await loadView("view", next)
        if (disposed) return false
        if (boot !== next.boot) throw new Error("Quota reader changed")
      }
      acceptList(next)
      return true
    } catch (error) {
      if (disposed || (started && started !== boot)) return false
      if (before !== rows.get(provider)) return true
      failed(error)
      return false
    }
  }
  // A shared reader can publish from another project. Keep only the newest
  // early card and account snapshots until the RPC confirms their source.
  let confirming = false
  function eventData(event, directory, spawn) {
    const data = event?.data?.boot ? event.data : event?.data?.data
    if (disposed || !data?.boot || retired.has(data.boot)) return
    const scoped = data.locationScoped || latest?.locationScoped
    const folder = event.directory ?? event.location?.directory
    if (scoped && directory && folder && directory !== folder) return
    if (boot === data.boot) return data
    if (scoped && (!directory || !folder) && (boot || !reading)) return
    if (!early.has(data.boot)) early.set(data.boot, { rows: new Map() })
    const pending = early.get(data.boot)
    if (data.provider) {
      const prev = pending.rows.get(data.provider)
      if (!prev || data.version > prev.version) pending.rows.set(data.provider, data)
    } else if (!pending.view || data.seq > pending.view.seq) pending.view = data
    if (!boot && reading) return
    if (!confirming) {
      confirming = true
      spawn(async () => {
        try { await loadView() } finally { confirming = false }
      })
    }
  }
  return { eventData, acceptView, acceptList, loadView, loadList, getList: provider => rows.get(provider), dispose() { disposed = true; early.clear() } }
}

export { snapshots, channel }
