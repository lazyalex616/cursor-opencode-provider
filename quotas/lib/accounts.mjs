// The host owns the connections. Clients receive short-lived row handles, never
// credential IDs or login material. Preferences are local to this plugin.
import { createHash, randomUUID } from "node:crypto";
import { readActive, loginSubject, cursorScope, cursorTeamId } from "./providers.mjs";
import { orderAccounts } from "../readings.mjs";

export const FRESH_MS = 60_000;
const integrations = new Map([["copilot", "github-copilot"], ["cursor", "cursor"], ["openai", "openai"]]);
const names = { copilot: "Copilot", cursor: "Grok Build", openai: "ChatGPT" };
const denied = code => ({ ok: false, code });
const credits = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const hash = (...fields) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const storageKey = (provider, id) => "account-" + hash(integrations.get(provider), id);
const oauth = c => c?.type === "credential" && c.method === "oauth" && typeof c.id === "string" && c.id;

const errors = {
  inventory: ["Could not load accounts", "无法读取账号列表"],
  missing: ["Refresh the list and try again", "请刷新列表后重试"],
  busy: ["An account change is in progress", "正在修改账号，请稍候"],
  blocked: ["Check this sign-in in OpenCode", "请在 OpenCode 中检查此账号的登录状态"],
  paused: ["Resume quota checks first", "请先恢复额度查询"],
  active: ["Switch accounts before pausing", "请先切换到其他账号再暂停查询"],
  switch: ["Could not confirm the account switch", "未能确认账号切换结果"],
  edit: ["Could not save account preferences", "无法保存账号偏好设置"],
  name: ["Enter a name of up to 80 characters", "请输入不超过 80 个字符的名称"],
  unsupported: ["Account action unavailable", "此账号操作不可用"],
};
const fail = key => ({ ok: false, error: errors[key][0], errorZh: errors[key][1] });

function cleanName(value) {
  if (typeof value !== "string") return "";
  const name = value.trim();
  if (name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) return "";
  if (/(?:^|\s)(?:bearer |token |gh[pousr]_|github_pat_|sk-[\w-]{12,}|eyJ[\w-]+\.)/i.test(name)) return "";
  return name;
}

function label(connection, fallback = "") {
  const name = cleanName(connection?.label);
  return name && name !== connection.id ? name : fallback;
}

async function preferences(host, provider, connection) {
  if (!integrations.has(provider) || !host.storage?.get) return {};
  const saved = await host.storage.get(storageKey(provider, connection.id));
  return { alias: cleanName(saved?.alias), paused: provider === "copilot" && saved?.paused === true };
}

async function localConnections(host, provider) {
  const integrationID = integrations.get(provider);
  const api = host.integration;
  const info = api.get
    ? (await api.get({ integrationID })).data
    : (await api.list({})).data.find(item => item.id === integrationID);
  if (!info || info.id !== integrationID || !Array.isArray(info.connections)) throw Error();
  const seen = new Set();
  return info.connections.filter(connection => {
    if (!oauth(connection) || connection.experimental?.identity || seen.has(connection.id)) return false;
    seen.add(connection.id);
    return true;
  });
}

async function inventory(host, provider) {
  const connections = await localConnections(host, provider);
  const active = await host.integration.connection.active(integrations.get(provider));
  return { connections, activeID: oauth(active) ? active.id : undefined };
}

// A global override is unambiguous only for a single signed-in connection.
// In a picker the inventory is already known; a card can race a switch.
export async function cursorOverride(host, id, connections) {
  // An optional host lookup must not keep a row spinning after the reader returns.
  const lookup = async () => {
    const team = await cursorTeamId(host);
    if (!team) return;
    const eligible = (connections ?? await localConnections(host, "cursor"))
      .filter(c => c.status?.status !== "needs_auth");
    if (eligible.length === 1 && eligible[0].id === id) return team;
  };
  let timer;
  try {
    return await Promise.race([lookup(), new Promise(resolve => { timer = setTimeout(resolve, 1_000); })]);
  } catch { /* Missing inventory leaves each login on its own scope. */ }
  finally { clearTimeout(timer); }
}

function row(entry, zh) {
  const { id, name, active, paused, editable, loading, reading } = entry;
  const known = Number.isFinite(reading?.percent);
  const state = paused ? "paused" : loading ? "loading" : known ? "ready" : "error";
  const format = reading?.unit === "USD" ? dollars : credits;
  const balance = known && Number.isFinite(reading.remaining) ? format.format(reading.remaining) : "";
  const total = known && Number.isFinite(reading.total) ? " / " + format.format(reading.total) : "";
  const needsSignIn = entry.connection.status?.status === "needs_auth" || Boolean(reading?.expired);
  const detail = needsSignIn ? (zh ? "请重新登录" : "Sign in again") : paused ? (zh ? "已暂停查询" : "Paused")
    : state === "error" ? (zh ? "额度读取失败" : "Quota unavailable") : "";
  return {
    id, name, active, paused, editable, canRename: entry.canRename, state, local: true, cached: loading && known,
    scope: "local", canRelogin: true, needsSignIn, canRemove: true, removeBlock: active ? "ACTIVE" : "",
    percent: known ? reading.percent : 0, percentText: reading?.percentText ?? "-",
    tone: reading?.tone ?? "muted", detail,
    amount: balance ? (zh ? "剩余 " : "Remaining ") + balance + total
      : reading?.windows?.map(w => `${w.period} ${w.percentText}`).join(" · ") ?? "",
    reset: reading?.resetText ? (zh ? "重置 " : "Resets ") + reading.resetText : "",
  };
}

export function createAccounts({ ctx, emit, boot, onSelected = () => {} }) {
  const context = typeof ctx === "function" ? ctx : () => ctx;
  const lists = new Map();
  let disposed = false;
  for (const provider of integrations.keys()) {
    lists.set(provider, { items: [], version: 0, request: 0, busy: "", error: "" });
  }

  // Native sign-in happens on the client. Reserve only one attempt per provider
  // and bind its callback to a fresh, host-visible label. A row handle or a URL
  // supplied by a caller is never proof of who finished signing in.
  function pending(s) {
    if (s.login && s.login.expires <= Date.now()) delete s.login;
    return s.login;
  }

  async function signIn(provider, { stage, ticket, id }) {
    const s = lists.get(provider);
    if (!s || disposed) return denied("STALE");
    const host = context();
    const attempt = pending(s);
    if (stage === "begin") {
      if (attempt || s.busy) return denied("BUSY");
      const target = id ? s.items.find(e => e.id === id) : null;
      if (id && !target) return denied("STALE");
      const session = s.login = {
        ticket: randomUUID(), label: `${names[provider]} ${randomUUID().slice(0, 12)}`,
        expires: Date.now() + 60 * 60_000,
      };
      try {
        const { connections } = await inventory(host, provider);
        if (connections.some(c => c.label === session.label)) return denied("AMBIGUOUS");
        if (target) {
          const source = connections.find(c => c.id === target.connection.id);
          if (!source || disposed) return denied("STALE");
          session.subject = await loginSubject(provider, await host.integration.connection.resolve(source));
          if (!session.subject) return denied("LOCAL_IDENTITY");
          session.source = source.id;
          session.alias = (await preferences(host, provider, source)).alias;
        }
        if (disposed || pending(s) !== session) return denied("STALE");
        session.before = new Set(connections.map(c => c.id));
        return { ok: true, ticket: session.ticket, label: session.label };
      } catch { return denied(target ? "LOCAL_IDENTITY" : "LOCAL_UNVERIFIED"); }
      finally { if (!session.before && s.login === session) delete s.login; }
    }
    if (!attempt?.before || attempt.ticket !== ticket || attempt.completing) return denied("STALE");
    if (stage === "cancel") {
      delete s.login;
      return { ok: true };
    }
    if (stage !== "complete") return denied("INVALID");
    attempt.completing = true;
    try {
      const { connections, activeID } = await inventory(host, provider);
      const matches = connections.filter(c => c.label === attempt.label && !attempt.before.has(c.id));
      if (matches.length !== 1) return denied(matches.length ? "AMBIGUOUS" : "LOCAL_UNVERIFIED");
      const login = matches[0];
      if (disposed || pending(s) !== attempt) return denied("STALE");
      // OpenCode activates its own callback before we compare the user. Even
      // a mismatched login must not leave the sidebar on the previous user.
      if (login.id === activeID) onSelected(provider);
      const value = await host.integration.connection.resolve(login);
      if (value?.type !== "oauth" || !value.access || login.status?.status === "needs_auth") return denied("LOCAL_UNVERIFIED");
      // The host can retire an invalidated credential when it creates the new
      // one. Compare with the pre-login subject without touching other rows.
      if (attempt.subject) {
        const who = await loginSubject(provider, value);
        if (!who) return denied("LOCAL_UNVERIFIED");
        if (attempt.subject !== who) return denied("LOCAL_MISMATCH");
      }
      if (disposed || pending(s) !== attempt) return denied("STALE");
      if (attempt.alias && !connections.some(c => c.id === attempt.source)) {
        const saved = await preferences(host, provider, login);
        if (!saved.alias && !disposed && host.storage?.set) {
          await host.storage.set(storageKey(provider, login.id), { ...saved, alias: attempt.alias });
        }
      }
      return { ok: true, scope: "local", renewed: Boolean(attempt.subject) };
    } catch { return denied("LOCAL_UNVERIFIED"); }
    finally {
      if (s.login === attempt) delete s.login;
      if (!disposed) void open(provider);
    }
  }

  // Only the OpenCode client has credential.remove. Grant the client one
  // confirmed removal of a unique, inactive sign-in. The native credential ID
  // stays in the host, never in an RPC result, editable field or dialog.
  async function remove(provider, input) {
    const s = lists.get(provider);
    if (!s || disposed) return denied("STALE");
    const prepare = input.stage === "prepare";
    const request = s.removal;
    if (prepare) {
      if (input.scope !== "local") return denied("INVALID");
    } else {
      if (!request || request.ticket !== input.ticket) return denied("STALE");
      delete s.removal;
      if (input.stage === "cancel") return { ok: true };
      if (input.stage !== "confirm" || !input.confirmed || request.expires <= Date.now()) return denied("STALE");
    }
    if (s.busy || pending(s)) return denied("SIGN_IN");
    const entry = s.items.find(e => e.id === (prepare ? input.id : request.id));
    if (!entry) return denied("STALE");
    const { connections, activeID } = await inventory(context(), provider);
    if (disposed || !s.items.includes(entry) || s.busy || pending(s)) return denied("STALE");
    const current = connections.find(c => c.id === entry.connection.id);
    if (!current) return denied("STALE");
    if (current.id === activeID) return denied("ACTIVE");
    if (connections.length <= 1) return denied("LAST");
    const native = label(current);
    if (!native || current.label !== native || native !== entry.connection.label) return denied("IDENTITY");
    if (connections.filter(c => label(c) === native).length !== 1) return denied("NATIVE_DUPLICATE");
    if (s.items.filter(e => e.name === entry.name).length !== 1) return denied("DUPLICATE_LABEL");
    if (!prepare) {
      if (current.id !== request.nativeID || entry.name !== request.name || native !== request.native ||
          request.expires <= Date.now()) return denied("STALE");
      return { ok: true, scope: "local" };
    }
    const ticket = randomUUID();
    s.removal = { ticket, id: entry.id, name: entry.name, native, nativeID: current.id, expires: Date.now() + 120_000 };
    return { ok: true, ticket, summary: { scope: "local", provider, name: entry.name, connectionLabel: native,
      disconnectCount: 1, linkedCount: 1 } };
  }

  function snapshot(provider) {
    const s = lists.get(provider);
    if (!s || disposed) return fail("unsupported");
    const items = s.items;
    const pending = items.filter(e => e.loading);
    const times = items.map(e => e.reading?.readAt).filter(Number.isFinite);
    const cached = pending.map(e => e.reading?.readAt).filter(Number.isFinite);
    const result = {
      boot, provider, version: s.version, busy: s.busy, notice: "",
      loading: pending.length > 0, done: items.length - pending.length, total: items.length,
      readAt: times.length ? Math.min(...times) : 0,
      cachedSince: cached.length ? Math.min(...cached) : null,
    };
    const render = zh => ({ ...result, error: s.error ? errors[s.error][zh ? 1 : 0] : "",
      rows: orderAccounts(items.map(e => row(e, zh))) });
    return { ...render(false), zh: render(true) };
  }

  function changed(provider) {
    const s = lists.get(provider);
    if (disposed) return;
    s.version++;
    try { emit(snapshot(provider)); } catch { /* A closing window can miss this update. */ }
  }

  // Resolve again before reusing a cached result. A connection ID can survive a
  // token rotation or provider-metadata change. Compare the full raw snapshot
  // only for reading freshness, never for a persistent account identity.
  async function read(host, provider, entry, previous, force, current, configured) {
    const [value, teamId] = await Promise.all([
      host.integration.connection.resolve(entry.connection),
      configured,
    ]);
    if (!current()) return;
    if (value?.type !== "oauth" || !value.access) return { blocked: true };
    const integrationID = integrations.get(provider);
    const revision = hash(entry.connection.id, value, provider === "cursor" ? cursorScope(value, teamId) : null);
    const old = previous?.cache;
    const valid = old?.revision === revision && !(old.reading?.windows ?? [old.reading])
      .some(w => Number.isFinite(w?.resetMs) && w.resetMs <= Date.now());
    if (valid && old.reading && !old.reading.error) {
      entry.reading = old.reading;
      if (force || Date.now() - old.reading.readAt >= FRESH_MS) changed(provider);
    }
    if (!force && valid && (old.pending || Date.now() - old.at < FRESH_MS)) {
      entry.cache = old;
      return old.pending ?? old.reading;
    }
    const login = { id: entry.connection.id, value, ...(teamId ? { teamId } : {}) };
    const cache = entry.cache = { revision };
    cache.pending = readActive({ [integrationID]: login }, undefined, [provider], undefined, boot).then(results => {
      cache.at = Date.now();
      cache.reading = results[provider];
      delete cache.pending;
      return cache.reading;
    });
    return cache.pending;
  }

  async function open(provider, force = false) {
    const s = lists.get(provider);
    if (!s || disposed) return fail("unsupported");
    if (s.busy) return snapshot(provider);
    const request = ++s.request;
    s.inventory = request;
    const host = context();
    const latest = () => !disposed && request === s.request;
    const old = new Map(s.items.map(e => [e.connection.id, e]));
    try {
      const { connections, activeID } = await inventory(host, provider);
      if (!latest()) return snapshot(provider);
      const canRename = Boolean(host.storage?.get && host.storage?.set);
      const items = await Promise.all(connections.map(async (connection, index) => {
        const saved = await preferences(host, provider, connection);
        const active = activeID === connection.id;
        const paused = !active && Boolean(saved.paused);
        const name = saved.alias || label(connection, `${names[provider]} ${index + 1}`);
        return {
          id: old.get(connection.id)?.id ?? randomUUID(), name, connection, active, paused,
          canRename, editable: provider === "copilot" && canRename,
          loading: !paused && connection.status?.status !== "needs_auth",
        };
      }));
      if (!latest()) return snapshot(provider);
      s.items = items;
      s.error = "";
    } catch {
      if (!latest()) return snapshot(provider);
      s.error = "inventory";
      s.items = [];
    } finally {
      if (s.inventory === request) s.inventory = undefined;
    }
    // An overlapping inventory refresh can be dropped after an activation.
    // Keep reads for the displayed list alive until a newer list replaces it.
    const displayed = s.items;
    const current = () => !disposed && displayed === s.items;
    changed(provider);
    const queue = displayed.filter(e => e.loading);
    const configured = provider === "cursor" && queue.length === 1
      ? cursorOverride(host, queue[0].connection.id, displayed.map(entry => entry.connection))
      : undefined;
    async function worker() {
      while (current() && queue.length) {
        const entry = queue.shift();
        let result;
        try {
          result = await read(host, provider, entry, old.get(entry.connection.id), force, current, configured);
        } catch { result = { error: true }; }
        if (!current()) return;
        entry.reading = result;
        entry.loading = false;
        changed(provider);
      }
    }
    for (let i = 0; i < 4 && queue.length; ++i) void worker();
    return snapshot(provider);
  }

  // Revalidate the handle on every change, so a client cannot supply an
  // unrelated native ID or select a connection removed since the picker opened.
  async function change(provider, id, action, name) {
    const s = lists.get(provider);
    if (disposed || !s) return fail("unsupported");
    if (s.busy || pending(s)) return fail("busy");
    const entry = s.items.find(e => e.id === id);
    if (!entry) return fail("missing");
    const host = context();
    s.busy = id;
    changed(provider);
    let refresh = false;
    try {
      const { connections, activeID } = await inventory(host, provider);
      const connection = connections.find(c => c.id === entry.connection.id);
      if (!connection || disposed || !s.items.includes(entry)) return fail("missing");
      const saved = await preferences(host, provider, connection);
      if (disposed || !s.items.includes(entry)) return fail("missing");
      const active = activeID === connection.id;
      if (action === "select") {
        if (saved.paused && !active) return fail("paused");
        if (connection.status?.status === "needs_auth" || entry.reading?.blocked) return fail("blocked");
        if (!active) {
          await host.credential.activate({ credentialID: connection.id });
          const selected = await host.integration.connection.active(integrations.get(provider));
          if (!oauth(selected) || selected.id !== connection.id) return fail("switch");
          if (!disposed) {
            try { onSelected(provider); } catch { /* Activation already succeeded. */ }
          }
        }
        // Never let an inventory request from before this switch put the old
        // active flag back. The list may also have changed during activation.
        ++s.request;
        for (const item of s.items) item.active = item.id === id;
        return { ok: true, name: entry.name, changed: !active, scope: "local", shared: false, published: false,
          unread: !Number.isFinite(entry.reading?.percent) };
      }
      if (action === "rename" ? !entry.canRename : !entry.editable) return fail("unsupported");
      if (action === "rename") {
        saved.alias = cleanName(name);
        if (!saved.alias) return fail("name");
      } else if (action === "pause" || action === "resume") {
        if (action === "pause" && active) return fail("active");
        saved.paused = action === "pause";
      } else return fail("unsupported");
      // An inventory read from before this change would put the old name back.
      ++s.request;
      await host.storage.set(storageKey(provider, connection.id), saved);
      // A name leaves the balance alone. Only pause and resume need another read.
      if (action === "rename") entry.name = saved.alias;
      else refresh = true;
      return { ok: true, scope: "local", name: saved.alias || entry.name, paused: saved.paused };
    } catch {
      return fail(action === "select" ? "switch" : "edit");
    } finally {
      s.busy = "";
      changed(provider);
      if (refresh && !disposed) void open(provider);
    }
  }

  return {
    open, snapshot, signIn, remove,
    nativeEvent(provider, id, switched) {
      // Refresh a previously opened picker on an external switch. Ask the
      // host again because a newer switch may have overtaken this event.
      // While B is resolving, A may still look active. A second switch
      // back to A must supersede the pending inventory even in that case.
      const s = lists.get(provider);
      if (switched && s?.request && !s.busy && !pending(s) &&
          (s.inventory || !id || !s.items.some(e => e.active && e.connection.id === id))) void open(provider);
      return false; // The normal sidebar switch handler must still run.
    },
    select: (provider, id) => change(provider, id, "select"),
    edit: (provider, id, action, name) => ["rename", "pause", "resume"].includes(action)
      ? change(provider, id, action, name) : Promise.resolve(fail("unsupported")),
    async displayName(provider, connection) {
      if (disposed || !oauth(connection)) return "";
      try { return (await preferences(context(), provider, connection)).alias || label(connection); }
      catch { return label(connection); }
    },
    dispose() { disposed = true; lists.clear(); },
  };
}
