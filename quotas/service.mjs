// Terminal and Desktop share a hub. The bundled provider reads project-local
// settings, while a managed account store can share one hub across Locations.
import { createHash, randomUUID } from "node:crypto";
import { MINUTE } from "./lib/time.mjs";
import { mergeReadings, orderAccounts, PROVIDERS } from "./readings.mjs";
import { scheduleQuota, watchQuota } from "./refresh.mjs";
import { QUOTA_RPC } from "./rpc.js";
import { cursorSubject, chatgptSubject } from "./lib/providers.mjs";
import { buildView } from "./view.mjs";
import { COPILOT_HEADER, copilotHeader, openaiFrame, nextReadAt, shown } from "./live.mjs";

// Clients call `view` every two minutes; without one for this long nobody is watching.
const WATCH_MS = 5 * MINUTE;
const integration = key => key === "copilot" ? "github-copilot" : key;
// Profiles can add read-only cards. Only the built-in connections have account RPCs.
const ACCOUNT_PROVIDERS = [...PROVIDERS];
const INTEGRATIONS = new Map(ACCOUNT_PROVIDERS.map(key => [integration(key), key]));

const digest = value => createHash("sha256").update(String(value)).digest("hex");

function createHub(profile, symbol, localize) {
  profile.begin?.();
  const boot = randomUUID();
  const activeIds = new Map();
  const listeners = [];
  // During overlapping setup, only an established RPC can carry updates.
  const active = () => listeners.find(listener => listener.registration) ?? listeners[0];
  const context = () => active()?.ctx;
  let data = null;
  let seq = 0;
  let refreshing = false;
  let lastSeen = 0;
  let stopped = false;
  // Hash of the active Copilot token at the last read: a reply header counts only
  // when its request used that token, so a reply from before a switch is ignored.
  let copilotAuth = null;
  // A v2.6.x receive hook has no headers. Bind its preceding handshake to the
  // active card, invalidating the binding on a switch even if A -> B -> A.
  let openaiAuth = null;
  let cursorFirst = 0;
  // When each provider last received a reading with a model reply (diagnosis only).
  let liveAt = {};
  let reader, accounts, clock, linger, cursorTimer, recoveryTimer, expiryTimer;
  let epoch = 0;

  const identities = new Map();
  let authCheck;
  let revision = 0;
  function resetLive(key) {
    if (!key || key === "openai") {
      epoch += 1;
      openaiAuth = null;
      clearTimeout(recoveryTimer);
    }
    if (!key || key === "copilot") copilotAuth = null;
    if (!key || key === "cursor") {
      clearTimeout(cursorTimer);
      cursorFirst = 0;
    }
    if (key) delete liveAt[key];
    else liveAt = {};
  }

  // Clients receive RPC events from every location, so one location emitting is enough.
  const emit = (name, payload) => {
    if (stopped) return;
    try { void active()?.registration?.events.emit(name, payload).catch(() => {}); } catch {}
  };
  function view() {
    // One cached snapshot serves windows with different languages. Language
    // selection is local to each client and never initiates a quota request.
    const now = Date.now();
    // Honor the source's observation time across sleep and pending reads.
    // If a soft deadline is supplied, mark the last reading before hiding it.
    for (const [key, row] of Object.entries(data ?? {})) {
      if (Number.isFinite(row?.validFrom) && now < row.validFrom) {
        data[key] = profile.display({ error: "Reading unavailable", blocked: true });
      } else if (Number.isFinite(row?.validUntil) && row.validUntil <= now) {
        data[key] = profile.display({ error: row.expiryError || "Reading expired", blocked: true });
      } else if (!row?.stale && Number.isFinite(row?.freshUntil) && row.freshUntil <= now) {
        data[key] = { ...row, stale: true };
      }
    }
    const en = buildView(data, now, seq, boot, refreshing, "en");
    const zh = buildView(data, now, seq, boot, refreshing, "zh");
    const views = profile.primary === "zh" ? { ...zh, en } : { ...en, zh };
    return { ...views, live: { ...liveAt },
      ...(profile.locationScoped ? { locationScoped: true } : {}),
      ...(accounts?.signIn || profile.requiresTicket ? { accountSignIn: Boolean(accounts?.signIn) } : {}) };
  }
  const publish = () => {
    if (stopped) return;
    seq += 1;
    emit("updated", view());
    clearTimeout(expiryTimer);
    const next = Math.min(...Object.values(data ?? {}).flatMap(r =>
      [r?.validUntil, r?.stale ? null : r?.freshUntil]).filter(Number.isFinite));
    if (Number.isFinite(next)) expiryTimer = scheduleQuota(publish, Math.min(2147483647, Math.max(1, next - Date.now())));
  };
  const wanted = () => !stopped && listeners.length > 0 && Date.now() - lastSeen < WATCH_MS;

  // Some integrations share an external change signal. Compare only
  // in-memory identity digests before refreshing individual providers.
  // `owner` changes with the account. `detail` also follows a new name or a renewed
  // token of the same account. A login without account IDs is known by its token.
  function identity(login,provider) {
    const v = login?.value;
    const token = v?.access || v?.refresh;
    const user = provider === "cursor" ? cursorSubject(v) : provider === "openai" ? chatgptSubject(v) : null;
    const account = provider==='openai' ? v?.metadata?.accountID ?? v?.metadata?.accountId ?? v?.accountId : null;
    return {
      owner: digest(JSON.stringify([provider, login?.error, user || login?.id || token, account])),
      detail: digest(JSON.stringify([login?.id,login?.label,v])),
    };
  }

  function checkSelection() {
    clearTimeout(authCheck);
    authCheck = scheduleQuota(async () => {
      if (!reader) return;
      const version = revision;
      try {
        const logins = await profile.logins(context(), [...ACCOUNT_PROVIDERS], accounts);
        if (!reader) return;
        if (revision !== version) { checkSelection(); return; }
        for (const [id, key] of INTEGRATIONS) {
          const before = identities.get(key);
          if (!before) continue;
          const after = identity(logins[id],key);
          if (before.owner !== after.owner) hub.credentialSwitched(key);
          else if (before.detail !== after.detail) {
            // Still the same account: read it again without clearing its card.
            identities.set(key, after);
            reader.refresh(true, [key]);
          }
        }
      } catch {
        // A transient local service outage must not blank a healthy sidebar.
        if (reader && wanted()) authCheck = scheduleQuota(checkSelection, 15_000);
      }
    }, 500);
  }

  async function read(onCard, keys, current) {
    // An intervening refresh already covers turns queued before it started.
    if (keys.includes("cursor")) {
      clearTimeout(cursorTimer);
      cursorFirst = 0;
    }
    if (profile.independent && keys.length > 1) {
      // Finish the pass only once every independent reader has settled.
      // The watcher's normal failure path covers any missing cards.
      await Promise.allSettled(keys.map(key => read(onCard, [key], k => current(k ?? key) && (k == null || k === key))));
      return;
    }
    const s = profile.readers();
    const logins = await profile.logins(context(), keys, accounts);
    if (!current()) return;
    for (const [id, key] of INTEGRATIONS) {
      if (current(key)) activeIds.set(key, logins[id]?.id);
      if (current(key) && profile.stamp) identities.set(key, identity(logins[id],key));
    }
    const gh = logins["github-copilot"]?.value;
    const copilot = gh?.access;
    const hash = copilot ? digest(copilot) : null;
    const ai = logins.openai?.value;
    const account = ai?.metadata?.accountID ?? ai?.metadata?.accountId ?? ai?.accountId;
    const token = ai?.access ? digest(ai.access) : null;
    const owner = account ? digest(account) : null;
    // Never attach a new token to a card still showing the previous identity.
    if (current("copilot") && hash !== copilotAuth) copilotAuth = null;
    if (current("openai") && (token !== openaiAuth?.token || owner !== openaiAuth?.owner)) openaiAuth = null;
    await s.readActive(logins, (key, reading) => {
      if (!current(key)) return;
      if (key === "copilot") copilotAuth = reading?.blocked ? null : hash;
      if (key === "openai") {
        if (reading?.blocked || reading?.expired || !reading?.accountKey) openaiAuth = null;
        else if (owner && token) openaiAuth ??= { token, owner };
        if (reading?.expired && profile.recover) reading = renewOpenai(reading);
      }
      const login = logins[integration(key)];
      onCard(key, profile.display(reading, login));
    }, keys.filter(current), undefined, profile.locationScoped ? boot : undefined);
  }

  // A reading that arrived with a model reply: keep the card's identity, replace
  // its numbers, and publish only when something a client shows changed.
  function live(key, reading) {
    if (!reader || reader.settling(key) || !data || data.error) return;
    const card = data[key];
    if (!card || card.disconnected || card.blocked || card.expired || (card.error && !card.accountKey)) return;
    const identity = { displayName: card.displayName, accountKey: card.accountKey, unit: card.unit,
      expiresAt: card.expiresAt, expiryNote: card.expiryNote };
    const next = profile.readers().sidebarReading({ ...identity, ...reading });
    reader.seen(key);
    liveAt[key] = Date.now();
    if (shown(next) === shown(card)) return;
    data = mergeReadings(data, { [key]: next });
    publish();
  }

  // An optional host adapter can request sign-in recovery after a 401.
  function renewOpenai(reading) {
    const pass = epoch;
    const relevant = () => pass === epoch && data?.openai?.expired && data.openai.accountKey === reading.accountKey;
    return profile.recover(reading, outcome => {
      if (!relevant()) return;
      if (outcome.ok) {
        clearTimeout(recoveryTimer);
        recoveryTimer = scheduleQuota(() => { if (relevant()) reader?.refresh(true, ["openai"]); }, 3000);
      } else {
        data = { ...data, openai: profile.display({ ...data.openai, error: outcome.text }) };
        publish();
      }
    });
  }

  // Align to the next local minute, including after sleep. Never query on a clock tick.
  const tick = () => {
    if (wanted()) publish();
    clock = scheduleQuota(tick, MINUTE - Date.now() % MINUTE);
  };

  function start() {
    reader = watchQuota(update => {
      if (!update || update.error) resetLive();
      data = update ? mergeReadings(data, update) : null;
      publish();
    }, {
      read,
      wanted,
      pollMs: profile.pollMs,
      onCheck: () => {
        void accounts?.checkChanges?.();
      },
      stamp: profile.stamp,
      onAuthChange: checkSelection,
      onSwitch(key) {
        // Drop the former account immediately. Keep only the card geometry,
        // never its identity, balance or expiry, while the new login loads.
        resetLive(key);
        const old = data?.[key];
        const placeholder = {
          switching: true, hadName: Boolean(old?.displayName || old?.hadName),
          slots: old?.windows?.length || old?.slots || 1,
        };
        data = { ...(data?.error ? {} : data), [key]: placeholder };
        publish();
      },
      onBusy(busy) {
        refreshing = busy;
        publish();
      },
    });
    accounts = profile.makeAccounts({
      ctx: context, boot,
      emit: snapshot => emit("accounts", localize(snapshot)),
      onSelected: key => hub.credentialSwitched(key),
    });
    clock = scheduleQuota(tick, MINUTE - Date.now() % MINUTE);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(linger);
    clearTimeout(clock);
    clearTimeout(authCheck);
    resetLive();
    reader?.dispose();
    clearTimeout(expiryTimer);
    accounts?.dispose();
    reader = accounts = undefined;
    listeners.length = 0;
    data = null;
    if (globalThis[symbol] === hub) delete globalThis[symbol];
  }

  const hub = {
    view, stop,
    // Report only the running implementation. This read never enrolls a
    // watcher, lists accounts or schedules a provider request.
    inspect: () => ({boot, accountSignIn: Boolean(accounts?.signIn), ...profile.runtime?.()}),
    async remove(provider,input) {
      if (!accounts?.remove || stopped) return {ok:false,code:'UNAVAILABLE'};
      const result = await accounts.remove(provider,input);
      if (input.stage !== 'confirm' || stopped || profile.localAccounts) return result;
      return {...result,list:localize(accounts.snapshot(provider))};
    },
    // A client is looking: read whatever is old, then keep it fresh.
    touch() {
      lastSeen = Date.now();
      if (!refreshing) reader?.refreshDue();
    },
    refresh() {
      lastSeen = Date.now();
      reader?.refresh(true);
    },
    // GitHub Copilot puts the account's premium snapshot on every reply.
    onCopilotReply(request, response) {
      const value = response?.headers?.get?.(COPILOT_HEADER);
      const reading = value && copilotHeader(value);
      if (!reading || !copilotAuth) return;
      const auth = String(request?.headers?.get?.("authorization") ?? "").replace(/^(bearer|token)\s+/i, "");
      if (auth && digest(auth) === copilotAuth) live("copilot", reading);
    },
    // The ChatGPT Codex socket sends the plan's limits at the start of every call.
    bindOpenai(headers) {
      if (!openaiAuth || reader?.settling("openai")) return;
      const h = new Headers(headers);
      const auth = (h.get("authorization") || "").replace(/^bearer\s+/i, "");
      const account = h.get("chatgpt-account-id");
      if (!auth || digest(auth) !== openaiAuth.token) return;
      if (account && digest(account) !== openaiAuth.owner) return;
      return openaiAuth;
    },
    onOpenaiFrame(frame, binding) {
      if (!binding || binding !== openaiAuth) return;
      const body = openaiFrame(frame);
      if (!body) return;
      const reading = profile.readers().interpretOpenai(body);
      if (!reading.error) live("openai", reading);
    },
    // Cursor sends no usage with a reply: read it once the turns pause, throttled.
    onCursorTurn() {
      if (!reader || reader.settling("cursor") || !wanted()) return;
      const now = Date.now();
      if (!cursorFirst) cursorFirst = now;
      const at = nextReadAt({ now, first: cursorFirst, lastRead: reader.readAt("cursor") });
      clearTimeout(cursorTimer);
      cursorTimer = scheduleQuota(() => {
        cursorFirst = 0;
        reader?.refresh(false, ["cursor"]);
      }, Math.max(0, at - now));
    },
    credentialUpdated(key, id) {
      if (id && activeIds.get(key) !== id) return;
      if (key === "copilot") copilotAuth = null;
      if (key === "openai") openaiAuth = null;
    },
    credentialSwitched(key) {
      if (profile.locationScoped && !lastSeen) return;
      revision += 1;
      if (key) identities.delete(key);
      else identities.clear();
      reader?.selectionChanged(key);
    },
    accounts: (provider, force) => accounts.open(provider, force),
    signIn: async (provider, request) => {
      if (!accounts?.signIn) return { ok: false };
      try { return localize(await accounts.signIn(provider, request)); }
      catch { return { ok: false }; }
    },
    accountChanged(provider, id, switched) { return accounts?.nativeEvent?.(provider, id, switched); },
    select: (provider, id) => accounts.select(provider, id),
    async edit(provider, id, action, name) {
      const result = await accounts.edit(provider, id, action, name);
      const list = accounts?.snapshot(provider);
      // Only the account in use has its name on a card.
      if (result.ok && action === "rename" && list?.rows?.some(r => r.id === id && r.active)) reader?.refresh(true, [provider]);
      return { result, list };
    },
    attach(listener) {
      clearTimeout(linger);
      listeners.push(listener);
      if (!reader) {
        // Startup can fail after the poller has already been allocated.
        try { start(); } catch (error) { stop(); throw error; }
      }
      return () => {
        const index = listeners.indexOf(listener);
        if (index < 0) return;
        listeners.splice(index, 1);
        if (listeners.length || stopped) return;
        if (profile.linger) linger = scheduleQuota(stop, profile.linger);
        else stop();
      };
    },
  };
  return hub;
}

const providerOf = input => ACCOUNT_PROVIDERS.includes(input?.provider) ? input.provider : null;

// Adapters are supplied by the module entry point. No RPC input, environment
// variable or plugin option can choose a module to load.
export function createQuotaPlugin(profile) {
  const symbol = Symbol.for(profile.id);
  // Custom adapters may return rows in billing order. Apply the same display
  // policy to their RPC responses and progress events without touching inventory.
  const localize = value => {
    if (!profile.localize) return profile.locationScoped && Array.isArray(value?.rows)
      ? { ...value, locationScoped: true } : value;
    const out = profile.localize(value);
    return Array.isArray(out?.rows) ? { ...out, rows: orderAccounts(out.rows) } : out;
  };
  return {
    id: "quota-sidebar",
    async setup(ctx) {
      if (profile.skip?.()) return;
      // A new Location can replace another for the same directory while old
      // requests are still in flight. Give each its own context and boot id.
      const previous = profile.locationScoped ? undefined : globalThis[symbol];
      const revision = profile.revision?.() || profile.id;
      // Linger only helps a matching reload. Retire a superseded reader,
      // including any request that has not returned yet, before the new one runs.
      if (previous?.revision !== revision) previous?.stop?.();
      const hub = previous?.revision === revision ? previous : createHub(profile, symbol, localize);
      if (!profile.locationScoped) globalThis[symbol] = hub;
      hub.revision = revision;
      const listener = {ctx};
      const detach = hub.attach(listener);
      const controller = new AbortController();
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ types: ["credential.switched", "credential.updated"], signal: controller.signal })) {
            if (controller.signal.aborted) break;
            const key = INTEGRATIONS.get(event.data?.integrationID);
            if (!key) continue;
            try {
              if (await hub.accountChanged(key, event.data.credentialID, event.type === "credential.switched")) continue;
            } catch {
              // A failed picker update must not terminate the sidebar's event subscription.
            }
            if (controller.signal.aborted) break;
            if (event.type === "credential.updated") hub.credentialUpdated(key, event.data.credentialID);
            else hub.credentialSwitched(key);
          }
        } catch {
          // Aborted on unload.
        }
      })();
      // Quota that arrives with model replies keeps the cards current without extra
      // requests (live.mjs). Each Location sees only its own sessions' replies.
      const hooks = [];
      const hook = async (name, callback, providerID) => {
        try { hooks.push(await ctx.session.hook(name, input => { try { callback(input); } catch {} }, { providerID })); }
        catch { /* an older host without the hook: the timer still refreshes */ }
      };
      await hook("http.response", input => hub.onCopilotReply(input.request, input.response), "github-copilot");
      // Keep concurrent title/compaction requests and different locations apart.
      // The host calls handshake once per model call, including reused sockets.
      const bindings = new Map();
      const socketKey = input => input.sessionID && input.kind && input.sessionID + ":" + input.kind;
      await hook("experimental.ws.handshake", input => {
        const key = socketKey(input);
        if (!key) return;
        bindings.delete(key);
        const auth = hub.bindOpenai(input.headers);
        if (!auth) return;
        if (bindings.size >= 256) bindings.delete(bindings.keys().next().value);
        bindings.set(key, auth);
      }, "openai");
      await hook("experimental.ws.receive", input => hub.onOpenaiFrame(input.frame, bindings.get(socketKey(input))), "openai");
      for (const provider of ["grokbuild", "cursor"]) await hook("model.request", () => hub.onCursorTurn(), provider);
      const release = () => {
        if (controller.signal.aborted) return;
        controller.abort();
        detach();
        bindings.clear();
        for (const h of hooks.splice(0)) void h.dispose().catch(() => {});
        void listener.registration?.dispose().catch(() => {});
      };
      try {
        listener.registration = await ctx.rpc.register(QUOTA_RPC, {
          view: async input => {
            if (input?.inspect === true) return hub.inspect();
            hub.touch();
            return hub.view();
          },
          refresh: async () => {
            hub.refresh();
            return hub.view();
          },
          accounts: async (input) => {
            const provider = providerOf(input);
            if (!provider) return { ok: false, error: "Unsupported provider", errorZh: "未知的账号类型" };
            hub.touch();
            return localize(await hub.accounts(provider, input.force === true));
          },
          signIn: async (input) => {
            const provider = providerOf(input);
            if (!provider) return { ok: false };
            const { stage, id, ticket } = input;
            if (stage === "begin" && ticket === undefined && (id === undefined || (typeof id === "string" && id))) {
              return hub.signIn(provider, id === undefined ? { stage } : { stage, id });
            }
            if ((stage === "complete" || stage === "cancel") &&
                id === undefined && typeof ticket === "string" && ticket) {
              return hub.signIn(provider, { stage, ticket });
            }
            return { ok: false };
          },
          select: async (input) => {
            const provider = providerOf(input);
            if (!provider) return { ok: false, error: "Unsupported provider", errorZh: "未知的账号类型" };
            return localize(await hub.select(provider, String(input.id ?? "")));
          },
          remove: async input => {
            const provider = providerOf(input);
            if (!provider) return {ok:false,code:'INVALID'};
            const {stage,id,scope,ticket,confirmed} = input;
            try {
              const allowed = profile.localAccounts ? scope === "local" : scope === undefined || scope === "shared";
              if (stage === "prepare" && typeof id === "string" && id && allowed && ticket === undefined)
                return await hub.remove(provider, { stage, id, scope: scope ?? "shared" });
              if (typeof ticket === 'string' && ticket && id === undefined && scope === undefined &&
                  (stage === 'cancel' || (stage === 'confirm' && confirmed === true)))
                return await hub.remove(provider,{stage,ticket,confirmed:confirmed === true});
              return {ok:false,code:'INVALID'};
            } catch {return {ok:false,code:'UNAVAILABLE'};}
          },
          edit: async (input) => {
            const provider = providerOf(input);
            if (!provider) return { ok: false, error: "Unsupported provider", errorZh: "未知的账号类型" };
            const { result, list } = await hub.edit(provider, String(input.id ?? ""), String(input.action ?? ""), input.value ?? input.name);
            // The saved list travels with the answer, so a client need not load it again.
            return result.ok && list?.rows ? { ...localize(result), list: localize(list) } : localize(result);
          },
        });
      } catch (error) {
        release();
        throw error;
      }
      return release;
    },
  };
}
