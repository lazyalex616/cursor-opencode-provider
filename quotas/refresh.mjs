// Sidebar refresh schedule inside the service. `read(onCard, keys, current)` makes one pass
// over the requested active logins and reports each card as it lands; `display`
// receives those cards, `{ error }` for a failed pass, or null when the selection
// changed. A provider is read again once its last reading (polled, or a live one
// the hub reports through `seen`) is REFRESH_MS old.
import { MINUTE } from "./lib/time.mjs";
import { PROVIDERS } from "./readings.mjs";

export const REFRESH_MS = 3 * MINUTE;
const DUE_CHECK_MS = MINUTE;
const SELECTION_CHECK_MS = 15_000;
const SELECTION_SETTLE_MS = 5_000;
// Native activation has already been confirmed. Only coalesce duplicate events.
const SWITCH_DELAY_MS = 350;
const PASS_LIMIT_MS = MINUTE;

const noChange = () => 0;

/** Pending sidebar work belongs to the host process and can end with it. */
export function scheduleQuota(callback, ms) {
  const handle = setTimeout(callback, ms);
  handle.unref?.();
  return handle;
}

export function watchQuota(display, {
  read, stamp = noChange, wanted = () => true, onBusy = () => {},
  onAuthChange, onSwitch, onCheck, now = () => Date.now(), pollMs = {},
}) {
  const fast = new Map(Object.entries(pollMs).filter(([key, ms]) =>
    PROVIDERS.includes(key) && Number.isSafeInteger(ms) && ms >= 1000 && ms < REFRESH_MS));
  const passes = new Set();
  const queued = new Set();
  const settling = new Map();
  const readAt = Object.fromEntries(PROVIDERS.map(key => [key, 0]));
  let stopped = false;
  let lastAuth = stamp();
  let fullSettle;
  let busy = false;

  function notifyBusy() {
    const next = !stopped && ([...passes].some(pass => !pass.quiet) || settling.size > 0);
    if (next !== busy) { busy = next; onBusy(busy); }
  }

  function discard(pass) {
    clearTimeout(pass.timer);
    passes.delete(pass);
  }

  // A switched card can be re-read even while a different provider is slow.
  // Delete it from old requests without disturbing their other results.
  function invalidate(key) {
    queued.delete(key);
    for (const pass of passes) {
      if (pass.pending.delete(key) && !pass.pending.size) discard(pass);
    }
  }

  function cancel() {
    clearTimeout(fullSettle);
    fullSettle = undefined;
    for (const timer of settling.values()) clearTimeout(timer);
    settling.clear();
    for (const pass of passes) discard(pass);
    queued.clear();
  }

  function selectionChanged(key) {
    if (stopped) return;
    if (PROVIDERS.includes(key)) {
      invalidate(key);
      readAt[key] = 0;
      const first = !settling.has(key);
      clearTimeout(settling.get(key));
      settling.set(key, scheduleQuota(() => {
        settling.delete(key);
        refresh(true, [key]);
        notifyBusy();
      }, SWITCH_DELAY_MS));
      if (first) onSwitch?.(key);
      notifyBusy();
      return;
    }
    // Legacy signal without a provider. Service callers normally supply a key.
    if (!fullSettle) display(null);
    cancel();
    for (const k of PROVIDERS) readAt[k] = 0;
    fullSettle = scheduleQuota(() => { fullSettle = undefined; refresh(); }, SELECTION_SETTLE_MS);
    notifyBusy();
  }

  function switched() {
    const next = stamp();
    if (next === lastAuth) return false;
    lastAuth = next;
    if (onAuthChange) { onAuthChange(); return false; }
    selectionChanged();
    return true;
  }

  const pendingRead = key => [...passes].some(pass => pass.pending.has(key));
  // A view heartbeat can land during a long poll. Only an explicit refresh
  // should queue a follow-up for a provider whose read is still pending.
  const due = () => PROVIDERS.filter(key => !settling.has(key) && !pendingRead(key)
    && now() - readAt[key] >= (fast.get(key) ?? REFRESH_MS));

  // Between a long poll finishing and its next timer tick, a view can start
  // the next read. Keep it separate from any slower, visible provider checks.
  function refreshDue() {
    const visible = [], background = [];
    for (const key of due()) {
      if (fast.has(key) && readAt[key]) background.push(key);
      else visible.push(key);
    }
    if (visible.length) refresh(false, visible);
    if (background.length) refresh(false, background, true);
  }

  function refresh(force = false, keys = PROVIDERS, quiet = false) {
    if (stopped || switched() || fullSettle || (!force && !wanted()) || !keys.length) return;
    const pending = new Set();
    for (const key of PROVIDERS) {
      if (!keys.includes(key) || settling.has(key)) continue;
      if (pendingRead(key)) {
        if (force) queued.add(key);
      } else {
        pending.add(key);
        readAt[key] = now();
      }
    }
    if (!pending.size) return;

    const pass = { pending, quiet };
    passes.add(pass);
    notifyBusy();
    const current = key => !stopped && passes.has(pass) && (key === undefined || pending.has(key));
    const active = key => current(key) && !switched();
    const done = error => {
      if (!current()) return;
      discard(pass);
      if (pending.size) {
        const card = { error };
        display(pending.size === PROVIDERS.length ? card : Object.fromEntries([...pending].map(key => [key, card])));
      }
      const next = [...queued].filter(k => !pendingRead(k));
      for (const k of next) queued.delete(k);
      if (next.length) refresh(true, next);
      notifyBusy();
    };
    pass.timer = scheduleQuota(() => done("查询超时"), PASS_LIMIT_MS);
    Promise.resolve()
      .then(() => current() && read((key, reading) => {
        if (!pending.has(key) || !active(key)) return;
        pending.delete(key);
        display({ [key]: reading });
      }, [...pending], active))
      .then(() => done("没有读到额度"), error => done(error?.message || "额度读取失败"));
  }

  // A fast source must not change other providers' traffic or flash a global
  // spinner. The same pending/selection checks apply to every scheduled pass.
  const timer = setInterval(() => refresh(false, due().filter(key => !fast.has(key))), DUE_CHECK_MS);
  const extra = [...fast].map(([key, ms]) => setInterval(() => refresh(false, [key], true), ms));
  const watcher = stamp === noChange && !onCheck ? undefined : setInterval(() => {
    switched();
    onCheck?.();
  }, SELECTION_CHECK_MS);
  for (const handle of [timer, ...extra, watcher]) handle?.unref?.();
  return {
    refresh, due, refreshDue,
    seen(key) {
      if (!Object.hasOwn(readAt, key) || stopped) return;
      readAt[key] = now();
      invalidate(key);
      notifyBusy();
    },
    readAt: key => readAt[key] ?? 0,
    settling: key => Boolean(fullSettle || (key ? settling.has(key) : settling.size)),
    selectionChanged(key) {
      if (!key) lastAuth = stamp();
      selectionChanged(key);
    },
    dispose() {
      stopped = true;
      clearInterval(timer);
      for (const handle of extra) clearInterval(handle);
      clearInterval(watcher);
      cancel();
      notifyBusy();
    },
  };
}
