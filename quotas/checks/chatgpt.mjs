import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import plugin from "../server.js";
import { chatgptSubject, loginSubject } from "../lib/providers.mjs";
import { remove } from "../gui/actions.js";

const provider = "openai";
const workspace = "same-workspace";
const jwt = claims => `head.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
const auth = sub => ({
  type: "oauth", access: jwt({ sub, iss: "https://auth.openai.com" }),
  metadata: { accountID: workspace }, methodID: "chatgpt-browser",
});
const limits = (short, long, id = workspace) => Response.json({
  account_id: id,
  rate_limit: {
    primary_window: { used_percent: 100 - short, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 100 - long, limit_window_seconds: 604800 },
  },
});

async function fixture(t) {
  const calls = [], storage = new Map(), values = new Map(), changes = [];
  let rpc;
  const state = {
    connections: [],
    active: undefined,
    reply: token => token === values.get("native_a").access ? limits(99, 30) : limits(60, 85),
  };
  function add(id, label, subject) {
    const entry = { id, label, method: "oauth", type: "credential" };
    state.connections.push(entry);
    values.set(id, auth(subject));
    return entry;
  }
  state.active = add("native_a", "Alpha", "user_a");
  add("native_b", "Beta", "user_b");
  state.connections.push(
    { id: "platform_native", label: "Platform", method: "key", type: "credential" },
    { id: "external_native", label: "Imported", method: "oauth", type: "credential", experimental: { identity: "external" } },
    { type: "env", name: "KEY" },
  );
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, ...init });
    return state.reply(init.headers.Authorization.slice(7));
  });
  const integration = {
    get: async ({ integrationID: id }) => ({ data: { id, connections: id === provider ? state.connections : [] } }),
    connection: {
      active: async id => id === provider ? state.active : null,
      resolve: async c => values.get(c.id),
    },
  };
  const dispose = await plugin.setup({
    integration,
    storage: { get: async key => storage.get(key), set: async (k, v) => storage.set(k, v) },
    credential: { activate: async ({ credentialID }) => {
      state.active = state.connections.find(c => c.id === credentialID);
    } },
    event: { async *subscribe() {} },
    session: { async hook() { return { async dispose() {} }; } },
    rpc: { async register(_, handlers) {
      rpc = handlers;
      return { events: { async emit(name, event) { changes.push([name, event]); } }, async dispose() {} };
    } },
  });
  t.after(dispose);
  const snapshot = () => changes.findLast(([name]) => name === "accounts")?.[1];
  const open = async (force = false) => {
    await rpc.accounts({ provider, force });
    await tick();
    return snapshot();
  };
  const entry = label => state.connections.find(c => c.label === label);
  const row = label => snapshot().rows.find(r => r.name === label);
  return { rpc, add, values, calls, changes, state, storage, snapshot, open, row, entry, integration };
}

test("ChatGPT ranks the tightest limit, skips API keys and activates only an opaque native selection", async t => {
  const { rpc, calls, changes, state, open, row, storage } = await fixture(t);
  const { rows, zh } = await open();
  assert.deepEqual(rows.map(r => [r.name, r.percent, r.active]), [["Beta", 60, false], ["Alpha", 30, true]]);
  assert.deepEqual(zh.rows.map(r => r.amount), ["5h 60.00% · 7d 85.00%", "5h 99.00% · 7d 30.00%"]);
  assert.equal((await rpc.accounts({ provider: "openai-api" })).ok, false);
  assert.equal((await rpc.select({ provider, id: "native_b" })).ok, false);
  assert.equal((await rpc.select({ provider: "cursor", id: row("Beta").id })).ok, false);
  const id = row("Beta").id;
  const result = await rpc.select({ provider, id });
  assert.equal(result.scope, "local");
  assert.equal(state.active.id, "native_b");
  assert.ok(row("Beta").active);
  assert.ok((await rpc.edit({ provider, id, action: "rename", value: "New name" })).ok);
  assert.equal((await open()).rows[0].name, "New name");
  assert.ok(calls.length >= 2);
  for (const request of calls) {
    assert.equal(request.url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(request.headers["ChatGPT-Account-Id"], workspace);
    assert.equal(request.redirect, "error");
  }
  assert.doesNotMatch(JSON.stringify([changes, result, [...storage]]), /native_|_native|same-workspace|accountKey|head\.|user_[ab]|Platform|Imported/);
});

test("Late reads and mismatched workspace responses cannot populate the active account", async t => {
  const { state, values, open, row, rpc } = await fixture(t);
  const pending = Promise.withResolvers();
  const previous = values.get("native_b").access;
  state.reply = token => token === previous ? pending.promise : limits(5, 72, "different");
  await open();
  assert.equal(row("Alpha").state, "error");
  assert.equal(row("Beta").state, "loading");
  values.set("native_b", auth("new_user"));
  state.reply = () => limits(12, 25);
  await open();
  assert.equal(row("Beta").percent, 12);
  pending.resolve(limits(88, 85)); await tick();
  assert.equal(row("Beta").percent, 12);
  assert.equal((await rpc.select({ provider, id: row("Alpha").id })).ok, false);
});

test("An active platform key has no ChatGPT card and remains outside the picker", async t => {
  const { rpc, state, entry, open, calls } = await fixture(t);
  state.active = entry("Platform");
  await rpc.view(); await tick();
  const result = await rpc.view();
  assert.equal(result.providers.some(c => c.key === provider), false);
  assert.equal(calls.length, 0);
  assert.equal((await open()).rows.some(r => r.active), false);
});

for (const outcome of ["add", "renew", "different", "missing", "ambiguous", "cancel"]) {
  test(`ChatGPT sign-in: ${outcome} with the same workspace and distinct subjects`, async t => {
    const { rpc, open, row, state, add } = await fixture(t);
    await open();
    const start = { provider, stage: "begin", ...(outcome === "add" ? {} : { id: row("Alpha").id }) };
    if (outcome === "renew") await rpc.edit({ provider, id: start.id, action: "rename", name: "Alias" });
    const first = await rpc.signIn(start);
    assert.ok(first.ok && first.ticket && first.label);
    assert.equal((await rpc.signIn(start)).code, "BUSY");
    const complete = { provider, stage: "complete", ticket: first.ticket };
    assert.equal((await rpc.signIn({ ...complete, provider: "cursor" })).ok, false);
    if (outcome === "cancel") {
      assert.ok((await rpc.signIn({ ...complete, stage: "cancel" })).ok);
      assert.equal((await rpc.signIn(complete)).ok, false);
      return;
    }
    if (outcome === "renew") state.connections = state.connections.filter(c => c !== state.active);
    if (outcome !== "missing") state.active = add("native_c", first.label, outcome === "renew" ? "user_a" : "user_c");
    if (outcome === "ambiguous") add("native_d", first.label, "user_a");
    const result = await rpc.signIn(complete);
    if (outcome === "add" || outcome === "renew") {
      assert.deepEqual(result, { ok: true, scope: "local", renewed: outcome === "renew" });
    } else assert.equal(result.code, { different: "LOCAL_MISMATCH", missing: "LOCAL_UNVERIFIED", ambiguous: "AMBIGUOUS" }[outcome]);
    assert.equal((await rpc.signIn(complete)).ok, false);
    assert.doesNotMatch(JSON.stringify(result), /user_[a-z]|native|same-workspace/);
    assert.ok(state.connections.some(c => c.label === "Beta"));
    if (outcome === "renew") { await open(); assert.ok(row("Alias").active); }
  });
}

test("OAuth identity rejects labels, workspace IDs and partial third-party claims", async () => {
  assert.notEqual(chatgptSubject(auth("A")), chatgptSubject(auth("B")));
  assert.equal(chatgptSubject(auth("")), null);
  assert.equal(chatgptSubject({ access: jwt({ sub: " " }) }), null);
  assert.notEqual(chatgptSubject(auth("A")), chatgptSubject({ access: jwt({ sub: "A", iss: "another" }) }));
  assert.equal(chatgptSubject(auth("A")), chatgptSubject({ access: jwt({ "https://api.openai.com/auth": { chatgpt_user_id: "A" } }) }));
  assert.equal(await loginSubject("openai", { ...auth("A"), type: "key" }), null);
  assert.equal(await loginSubject("cursor", auth("issuer|A")), "issuer|A");
  let fetches = 0;
  const fetch = async () => { fetches++; return Response.json({ id: 54321 }); };
  assert.equal(await loginSubject("copilot", { ...auth("A"), metadata: { enterpriseURL: "https://example.invalid" } }, fetch), null);
  assert.equal(fetches, 0);
  assert.equal(await loginSubject("copilot", auth("A"), fetch), "54321");
});

for (const scenario of ["confirmed", "cancel", "different-host", "active", "duplicate", "unverified"]) {
  test(`Local ChatGPT disconnect: ${scenario}`, async t => {
    const { rpc, open, row, state, entry, integration } = await fixture(t);
    await open();
    const target = row("Beta");
    const calls = [], replies = [], removed = [];
    const result = await remove({
      provider, row: target, tr: (_, en) => en, update: assert.fail,
      current: () => !(scenario === "different-host" && calls.length),
      call: async input => {
        calls.push(input);
        const reply = await rpc.remove(input);
        replies.push(reply);
        return reply;
      },
      confirm: async (_, message) => {
        assert.match(message, /this OpenCode server only/);
        if (scenario === "active") state.active = entry("Beta");
        if (scenario === "duplicate") state.connections.push({ ...entry("Beta"), id: "duplicate" });
        return scenario !== "cancel";
      },
      connections: async integrationID => (await integration.get({ integrationID })).data,
      disconnect: async id => {
        removed.push(id);
        if (scenario !== "unverified") state.connections = state.connections.filter(c => c.id !== id);
      },
      reload: open,
    });
    assert.equal(Boolean(result.ok), scenario === "confirmed");
    assert.deepEqual(removed, ["confirmed", "unverified"].includes(scenario) ? ["native_b"] : []);
    assert.doesNotMatch(JSON.stringify({ replies, calls }), /native_|head\.|same-workspace/);
    if (scenario === "confirmed") {
      assert.equal(row("Beta"), undefined);
      assert.equal((await rpc.remove(calls.at(-1))).ok, false);
    }
  });
}
