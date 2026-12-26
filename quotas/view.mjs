// Turns merged readings into the display-ready view every client draws as is.
// Clients only map tones to their own colors; all text and countdowns are made here.
import { MINUTE, localMinute, loginWarning, resetCountdown } from "./lib/time.mjs";
import { TITLES, PROVIDERS, amountLine, meterTitle, resetLine, collapsedSummary } from "./readings.mjs";

// Only display fields supplied by the adapter cross the RPC boundary.
function message(reading, en) {
  if (en && reading.messageEn) return reading.messageEn;
  if (!en && reading.messageZh) return reading.messageZh;
  if (reading.expired) return en ? "Sign in again" : "请重新登录";
  if (reading.blocked) return en ? "Check your sign-in" : "请检查登录状态";
  return en ? "Quota unavailable" : "无法读取额度";
}

function chinesePeriod(value) {
  if (value === "Primary") return "主额度";
  if (value === "Secondary") return "次额度";
  const units = { d: "天", h: "小时", m: "分钟", s: "秒" };
  return value?.replace(/^(\d+)([dhms])$/, (_, n, unit) => n + " " + units[unit]);
}

const periods = { 天: "d", 小时: "h", 分钟: "m", 秒: "s" };
function duration(value) {
  if (value === "主额度") return "Primary";
  if (value === "次额度") return "Secondary";
  if (value === "不足 1 小时") return "<1h";
  if (value === "今日重置") return "Resets today";
  if (value === "待刷新") return "Reset due";
  return value?.replace(/^(\d+) (天|小时|分钟|秒)$/, (_, n, unit) => n + periods[unit]);
}

function englishWarning(text) {
  if (!text) return "";
  const days = /登录(\d+)天后过期/.exec(text);
  const when = days ? `in ${days[1]} days` : text === "登录明天过期" ? "tomorrow" : "today";
  return `Sign-in expires ${when}. Renewal may fail.`;
}

export function ageText(at, now = Date.now(), en = false) {
  const minutes = Math.floor((now - at) / MINUTE);
  if (!Number.isFinite(minutes) || minutes < 1) return en ? "just now" : "刚刚";
  if (en) return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
  return minutes < 60 ? `${minutes} 分钟前` : `${Math.floor(minutes / 60)} 小时前`;
}

function meter(key, reading, now, en) {
  const percent = reading.unlimited ? 100 : Math.max(0, Math.min(100, Number(reading.percent) || 0));
  const period = en ? duration(reading.period) : chinesePeriod(reading.period);
  const raw = resetCountdown(reading, now);
  const countdown = en ? duration(raw) : raw;
  const resetHint = /^(\d|不足)/.test(raw)
    ? (en ? `Resets in ${countdown}` : `${countdown}后重置`) : countdown;
  return {
    title: en ? [TITLES[key], period, countdown].filter(Boolean).join(" · ") : meterTitle(key, reading, now),
    terminalTitle: [TITLES[key], period, resetHint].filter(Boolean).join(" · "),
    // Multi-window providers label each bar by its window; others by the provider.
    label: en ? (period || TITLES[key]) : period ? (period.endsWith("额度") ? period : `${period}额度`) : TITLES[key],
    period: period ?? "",
    countdown,
    resetHint,
    percent,
    percentText: reading.percentText ?? "-",
    tone: reading.tone ?? "muted",
    amount: amountLine(reading),
    reset: en ? (reading.resetText ? `Resets  ${reading.resetText}` : "") : resetLine({ ...reading, period }),
    resetText: reading.resetText ?? "",
  };
}

function card(key, reading, now, en) {
  // One optional identity line per account keeps long names away from the countdown.
  const name = reading?.displayName ?? "";
  const base = { key, title: TITLES[key], name, accounts: key === "copilot" || key === "cursor" || key === "openai" };
  if (!reading) return { ...base, status: "loading", message: en ? "Loading…" : "读取中" };
  if (reading.switching) {
    // Keep the same row structure in both existing clients. The empty rail is
    // a placeholder, never a numeric reading or the previous account's bar.
    const meters = Array.from({ length: reading.slots || 1 }, () => ({
      title: TITLES[key], label: TITLES[key], percent: null, percentText: en ? "Loading…" : "加载中…",
      tone: "muted", amount: key === "openai" ? "" : en ? "Refreshing quota" : "正在读取新账号额度",
      resetHint: key === "openai" ? (en ? "Refreshing quota" : "正在刷新额度") : "",
    }));
    return { ...base, status: "ready", loading: true, meters,
      name: reading.hadName ? (en ? "Checking account…" : "正在确认账号…") : "", stale: "", warning: "", expiry: null };
  }
  const warning = key === "cursor" && !reading.error ? loginWarning(reading.expiresAt, now) : "";
  const expiryLabel = key === "openai" ? (en ? "Token expires" : "令牌到期") : (en ? "Sign-in expires" : "登录到期");
  const expiry = reading.expiresText
    ? { text: `${expiryLabel}  ${reading.expiresText}`, warn: Boolean(warning) }
    : null;
  if (reading.error) {
    return { ...base, status: "error", message: message(reading, en), expiry };
  }
  return {
    ...base,
    status: "ready",
    ...(Number.isFinite(reading.validFrom) ? {validFrom: reading.validFrom} : {}),
    ...(Number.isFinite(reading.validUntil) ? {validUntil: reading.validUntil} : {}),
    meters: (reading.windows ?? [reading]).map(w => meter(key, w, now, en)),
    expiry,
    stale: !reading.stale ? "" : en ? `Refresh failed · updated ${ageText(reading.readAt, now, true)}` : `${ageText(reading.readAt, now)}的数据，刷新失败`,
    warning: en ? englishWarning(warning) : warning ? `${warning}，自动续期可能失败` : "",
  };
}

const part = item => typeof item === "string" ? { text: item, tone: "muted" } : item;

export function buildView(data, now = Date.now(), seq = 0, boot = "", refreshing = false, locale = "en") {
  const en = locale !== "zh";
  const base = { boot, seq, at: now, clock: localMinute(now), refreshing };
  if (!data) return { ...base, status: "loading", summary: [part(en ? "· Loading…" : "· 读取中")], providers: [] };
  // A minute tick can cross a reset without a new network result. Apply the
  // same cutoff as mergeReadings to the expanded and collapsed views.
  for (const key of PROVIDERS) {
    const r = data[key];
    if (r?.stale && (r.windows ?? [r]).some(w => Number.isFinite(w.resetMs) && w.resetMs <= now)) {
      data = { ...data, [key]: { ...r, error: "Reset due", messageZh: "待刷新", messageEn: "Reset due" } };
    }
  }
  const summary = collapsedSummary(data, (text, tone) => ({ text, tone }), en);
  const parts = Array.isArray(summary) ? summary.map(part) : [part(summary)];
  if (data.error) return { ...base, status: "error", error: message(data, en), summary: parts, providers: [] };
  const providers = PROVIDERS.filter(key => !data[key]?.disconnected).map(key => card(key, data[key], now, en));
  if (!providers.length) return {
    ...base, status: "empty", providers,
    message: en ? "Connect Copilot, Grok Build or ChatGPT" : "请连接 Copilot、Grok Build 或 ChatGPT",
    summary: [part(en ? " · No connections" : " · 未连接")],
  };
  return { ...base, status: "ready", summary: parts, providers };

}
