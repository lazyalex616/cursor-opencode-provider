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

export { snapshots }
