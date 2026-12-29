import { resetCountdown } from "./lib/time.mjs";

export const TITLES = { copilot: "Copilot", cursor: "Grok Build", openai: "ChatGPT" };
export const PROVIDERS = Object.keys(TITLES);

// Account rows have a zero-width placeholder even when no quota was read.
// Rank the displayed percentage, never credits, dollars or the active flag.
function rank(row) {
  if (row.percentText === "∞") return Infinity;
  if (row.percentText === "-" || !Number.isFinite(row.percent) ||
      (row.state && row.state !== "ready" && !row.cached)) return -1;
  return row.percent;
}

export function orderAccounts(rows) {
  return [...rows].sort((a, b) => rank(b) - rank(a) ||
    String(a.name).localeCompare(String(b.name), "zh-CN") || String(a.id).localeCompare(String(b.id)));
}

const credits = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function amountLine({ used, total, unit, unlimited }) {
  if (unlimited || !unit || (!Number.isFinite(total) && !Number.isFinite(used))) return "";
  const format = unit === "USD" ? dollars : credits;
  const amount = n => Number.isFinite(n) ? format.format(n) : "-";
  return `${amount(used)} / ${amount(total)}${unit === "AI Credits" ? " AI credits" : ""}`;
}

export function meterTitle(key, reading, now) {
  const left = resetCountdown(reading, now);
  return left ? `${TITLES[key]} · ${left}` : TITLES[key];
}

// A window's duration is not the time left until it resets.
export function resetLine({ period, resetText }) {
  if (!resetText && !period) return "";
  const label = period?.endsWith("额度") ? period : `${period ?? ""}额度`;
  return `${label}重置  ${resetText ?? "未知"}`;
}

// Progress frames may omit providers. Reuse a failed reading only for a known
// matching account; a block, account change or whole-reader error clears it.
export function mergeReadings(previous, next, now = Date.now()) {
  if (next.error) return next;
  const merged = {};
  for (const k of PROVIDERS) {
    const fresh = next[k];
    const old = previous?.error ? undefined : previous?.[k];
    if (!fresh) merged[k] = old;
    else if (fresh.error) {
      const same = fresh.accountKey && old?.accountKey === fresh.accountKey && old.scopeKey === fresh.scopeKey;
      const keep = same && !fresh.blocked && !old.error && !(old.windows ?? [old])
        .some(w => Number.isFinite(w.resetMs) && w.resetMs <= now);
      merged[k] = keep ? {
        ...old, stale: true, staleError: fresh.error, displayName: fresh.displayName ?? old.displayName,
        expiresAt: fresh.expiresAt, expiresText: fresh.expiresText,
      } : fresh;
    } else merged[k] = { ...fresh, readAt: fresh.readAt ?? now };
  }
  return merged;
}

// Keep the marker on the affected provider, including multi-window OpenAI.
// Tight separators leave room for three "旧100.00%" values in the sidebar.
export function collapsedSummary(data, span, en = false) {
  if (data.error) return en ? "· Unavailable" : "· 读取失败";
  const items = PROVIDERS.filter(key => !data[key]?.disconnected).map(key => {
    const reading = data[key];
    if (reading?.switching) return span(en ? "…" : "加载中…", "muted");
    if (reading?.blocked || !reading) return span("-", "muted");
    if (reading.error) return span(en ? "!" : "失败", "danger");
    if (reading.stale) return span(`${en ? "~" : "旧"}${reading.percentText}`, "warning");
    return span(reading.percentText ?? "-", reading.tone);
  });
  const separator = PROVIDERS.some(key => data[key]?.stale) ? "/" : " / ";
  return ["(", ...items.flatMap((item, i) => i === 0 ? [item] : [separator, item]), ")"];
}
