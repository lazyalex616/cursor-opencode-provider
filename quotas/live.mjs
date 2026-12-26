// Quota readings that arrive with model replies, so the sidebar follows usage
// without extra quota requests. GitHub Copilot sends the account's premium
// snapshot as a response header on every reply; the ChatGPT Codex socket sends
// a `codex.rate_limits` frame on every call. Cursor sends neither, so a Cursor
// turn schedules one throttled read instead (`nextReadAt`).
import { MINUTE } from "./lib/time.mjs";

export const COPILOT_HEADER = "x-quota-snapshot-premium_interactions";
// Cursor's usage summary lags the reply by a few seconds.
export const LIVE_SETTLE_MS = 15_000;
// A long run of turns still gets a fresh number this often.
export const LIVE_MAX_WAIT_MS = 2 * MINUTE;
// Never read one provider more often than this on account of model use.
export const LIVE_MIN_MS = MINUTE;

const number = (params, key) => {
  if (!params.get(key)?.trim() || params.getAll(key).length !== 1) return null;
  const value = Number(params.get(key));
  return Number.isFinite(value) ? value : null;
};

/**
 * The premium snapshot header (`crUsed=…&ent=…&rem=…&rst=…&totRem=…`) as a
 * reading shaped like `interpretCopilot`'s, or null when it is not a usable
 * snapshot. `ent=-1` means unlimited; `rem` is the remaining percentage.
 */
export function copilotHeader(value) {
  if (typeof value !== "string" || !value) return null;
  const params = new URLSearchParams(value);
  const total = number(params, "ent");
  const percent = number(params, "rem");
  const remaining = number(params, "totRem");
  const used = number(params, "crUsed");
  const resetAt = params.get("rst") || null;
  const reset = resetAt ? resetAt.slice(0, 10) : null;
  if (total === -1) return { unlimited: true, percent: 100, total: null, used: null, remaining: null, reset, resetAt };
  if (!(total > 0) || percent === null || percent < 0 || percent > 100
    || remaining === null || remaining < 0 || remaining > total) return null;
  return { unlimited: false, total, used: used !== null && used >= 0 ? used : total - remaining, remaining, percent, reset, resetAt };
}

const windowOf = (w) => w && typeof w === "object" ? {
  used_percent: w.used_percent,
  limit_window_seconds: Number.isSafeInteger(w.window_minutes) ? w.window_minutes * 60 : undefined,
  reset_at: w.reset_at,
  reset_after_seconds: w.reset_after_seconds,
} : null;

/**
 * A `codex.rate_limits` socket frame as the usage endpoint's body, for
 * `interpretOpenai`, or null for any other frame. Called for every frame, so
 * other frames are rejected without parsing them.
 */
export function openaiFrame(frame) {
  if (typeof frame !== "string" || !frame.slice(0, 64).includes("codex.rate_limits")) return null;
  let body;
  try { body = JSON.parse(frame); } catch { return null; }
  if (body?.type !== "codex.rate_limits" || !body.rate_limits) return null;
  return { rate_limit: { primary_window: windowOf(body.rate_limits.primary), secondary_window: windowOf(body.rate_limits.secondary) } };
}

/**
 * When to read a provider after model use: LIVE_SETTLE_MS after the latest
 * turn, no later than LIVE_MAX_WAIT_MS after the first unread one, and never
 * sooner than LIVE_MIN_MS after the previous read.
 */
export function nextReadAt({ now, first = now, lastRead = 0 }) {
  return Math.max(lastRead + LIVE_MIN_MS, Math.min(now + LIVE_SETTLE_MS, first + LIVE_MAX_WAIT_MS));
}

// What a client shows of a reading; a live update that changes none of it is not published.
export function shown(reading) {
  if (!reading) return "";
  return JSON.stringify([reading.error ?? null, reading.stale ?? false, reading.percentText, reading.remaining, reading.used, reading.total, reading.unlimited,
    reading.resetText, (reading.windows ?? []).map(w => [w.percentText, w.resetText, w.period])]);
}
