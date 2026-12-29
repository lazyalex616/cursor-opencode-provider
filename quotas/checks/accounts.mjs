import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { createAccounts } from "../lib/accounts.mjs";

const github = "github-copilot";
const oauth = (id, label) => ({ id, label, type: "credential", method: "oauth" });
const premium = percent => Response.json({
  quota_snapshots: { premium_interactions: { entitlement: 100, remaining: percent, percent_remaining: percent } },
  quota_reset_date: "2032-02-05",
});
const plan = remaining => Response.json({
  individualUsage: { overall: { enabled: true, remaining, limit: 10000 } },
});

function fixture(t) {
  const first = oauth("native-first", "Blue");
  const second = oauth("native-second", "Red");
  const cursor = oauth("native-cursor", "Green");
  const connections = { [github]: [first, second], cursor: [cursor] };
  const active = { [github]: first, cursor };
  const logins = {
    [first.id]: { type: "oauth", access: "fixture-first" },
    [second.id]: { type: "oauth", access: "fixture-second" },
    [cursor.id]: {
      type: "oauth",
      access: ["head", Buffer.from('{"sub":"fixture-subject"}').toString("base64url"), "tail"].join("."),
      metadata: { teamID: 12 },
    },
  };
  const preferences = new Map();
  const teamHeaders = {};
  const requests = [], activations = [], changes = [], events = [], resolved = [];
  const original = globalThis.fetch;
  const replies = {
    "api.github.com": init => premium(init.headers.Authorization.endsWith("first") ? 10 : 80),
    "cursor.com": () => plan(4000),
  };
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(url);
    requests.push(endpoint);
    return replies[endpoint.hostname](init);
  };
  t.after(() => { globalThis.fetch = original; });
  const ctx = {
    provider: { async get({ providerID }) { return { data: { headers: providerID === "cursor" ? teamHeaders : {} } }; } },
    integration: {
      async get({ integrationID }) {
        return { location: {}, data: { id: integrationID, connections: connections[integrationID] } };
      },
      connection: {
        async active(integrationID) { return active[integrationID]; },
        async resolve(connection) { resolved.push(connection.id); return logins[connection.id]; },
      },
    },
    credential: {
      async activate(input) {
        activations.push(input);
        for (const [id, choices] of Object.entries(connections)) {
          const selected = choices.find(c => c.id === input.credentialID);
          if (selected) active[id] = selected;
        }
      },
    },
    storage: {
      async get(key) { return preferences.get(key); },
      async set(key, value) { preferences.set(key, value); },
    },
  };
  const create = () => {
    const adapter = createAccounts({ ctx: () => ctx, emit: value => events.push(value), boot: "test",
      onSelected: provider => changes.push(provider) });
    t.after(adapter.dispose);
    return adapter;
  };
  const api = create();
  return {
    api, create, ctx, first, second, cursor, connections, logins, replies, teamHeaders,
    requests, activations, changes, events, resolved, preferences,
  };
}

test("a delayed inventory cannot undo switching back to the previously active account", async t => {
  const { api, ctx, first, second, requests } = fixture(t);
  await api.open("copilot");
  await tick();
  const pending = Promise.withResolvers();
  ctx.integration.connection.active = () => pending.promise;
  api.nativeEvent("copilot", second.id, true);
  await tick();
  ctx.integration.connection.active = async () => first;
  api.nativeEvent("copilot", first.id, true);
  await tick();
  pending.resolve(second);
  await tick();
  const active = api.snapshot("copilot").rows.filter(row => row.active);
  assert.deepEqual(active.map(row => row.name), ["Blue"]);
  assert.equal(requests.length, 2);
});

test("the picker lists only native OAuth accounts and sends display fields in both languages", async t => {
  const { api, events, first, connections, resolved } = fixture(t);
  connections[github].push(first, { type: "env", name: "OTHER" },
    { type: "credential", method: "key", id: "api-key" },
    { ...oauth("shared-sign-in", "Team"), experimental: { identity: "Other provider" } });
  const initial = await api.open("copilot");
  assert.equal(initial.loading, true);
  assert.equal(initial.total, 2);
  assert.equal(initial.rows[0].active, true);
  assert.equal(initial.rows[1].editable, true);
  await tick();
  const snapshot = api.snapshot("copilot");
  assert.deepEqual(resolved, ["native-first", "native-second"]);
  assert.equal(snapshot.done, 2);
  assert.equal(snapshot.loading, false);
  assert.deepEqual(snapshot.rows.map(row => row.name), ["Red", "Blue"]);
  assert.equal(snapshot.rows[0].amount, "Remaining 80 / 100");
  assert.equal(snapshot.zh.rows[0].amount, "剩余 80 / 100");
  assert.equal(snapshot.zh.rows[0].id, snapshot.rows[0].id);
  assert.equal(snapshot.rows[0].reset, "Resets 2032-02-05");
  assert.equal(snapshot.zh.rows[0].reset, "重置 2032-02-05");
  assert.ok(events.some(e => e.loading && e.done === 1));
  assert.doesNotMatch(JSON.stringify(events), /native-|fixture-|accountKey|access|api-key|identity/);
});

test('remaining percentage beats a larger credit balance in both languages',async t=>{
  const {api,replies}=fixture(t);
  replies['api.github.com']=init=>init.headers.Authorization.endsWith('first')
    ? Response.json({quota_snapshots:{premium_interactions:{entitlement:1000,remaining:200,percent_remaining:20}}}) : premium(80);
  await api.open('copilot');await tick();
  const list=api.snapshot('copilot');
  for(const view of [list,list.zh])assert.deepEqual(view.rows.map(r=>r.percent),[80,20]);
});

test("activation requires a current opaque handle in the selected integration", async t => {
  const { api, changes, activations, connections, second } = fixture(t);
  const { rows } = await api.open("copilot");
  await api.open("cursor");
  await tick();
  assert.equal((await api.select("copilot", second.id)).ok, false);
  assert.equal((await api.select("cursor", rows[1].id)).ok, false);
  assert.equal((await api.edit("copilot", rows[1].id, "select")).ok, false);
  assert.equal((await api.open("openai-api")).ok, false);
  assert.equal((await api.open("__proto__")).ok, false);
  assert.equal((await api.select("copilot", rows[0].id)).changed, false);
  assert.deepEqual(activations, []);
  const selected = await api.select("copilot", rows[1].id);
  assert.equal(selected.changed, true);
  assert.equal(selected.shared, false);
  assert.equal(api.snapshot("copilot").rows.find(e => e.active).id, rows[1].id);
  connections[github].shift();
  assert.equal((await api.select("copilot", rows[0].id)).ok, false);
  assert.deepEqual(changes, ["copilot"]);
  assert.deepEqual(activations, [{ credentialID: second.id }]);
});

test("switches are serialized, require a successful host readback, and never forward host errors", async t => {
  const { api, ctx, changes } = fixture(t);
  const { rows } = await api.open("copilot");
  await tick();
  const pending = Promise.withResolvers();
  ctx.credential.activate = () => pending.promise;
  const switching = api.select("copilot", rows[1].id);
  assert.equal((await api.select("copilot", rows[1].id)).ok, false);
  pending.resolve();
  assert.equal((await switching).ok, false);
  assert.deepEqual(changes, []);
  ctx.credential.activate = async () => { throw Error("sensitive test data"); };
  const failure = await api.select("copilot", rows[1].id);
  assert.equal(failure.ok, false);
  assert.ok(failure.errorZh);
  ctx.integration.get = ctx.credential.activate;
  const state = await api.open("copilot");
  assert.deepEqual(state.rows, []);
  assert.doesNotMatch(JSON.stringify({ failure, state }), /sensitive/);
});

test("pause and rename affect plugin-local preferences, never the host credential", async t => {
  const { api, create, first, second, requests, preferences, activations } = fixture(t);
  const { rows } = await api.open("copilot");
  await tick();
  assert.equal((await api.edit("copilot", rows[0].id, "pause")).ok, false);
  assert.equal((await api.edit("copilot", rows[1].id, "rename", "bad\nalias")).ok, false);
  assert.equal((await api.edit("copilot", rows[1].id, "rename", "Work")).name, "Work");
  await tick();
  assert.equal(await api.displayName("copilot", second), "Work");
  assert.equal(await api.displayName("copilot", first), "Blue");
  assert.equal(second.label, "Red");
  assert.equal((await api.edit("copilot", rows[1].id, "pause")).paused, true);
  await tick();
  assert.equal((await api.select("copilot", rows[1].id)).ok, false);
  assert.deepEqual(activations, []);
  assert.doesNotMatch(JSON.stringify([...preferences]), /native-|fixture-/);
  const replacement = create();
  requests.length = 0;
  const reloaded = await replacement.open("copilot");
  await tick();
  const paused = reloaded.rows.find(r => r.paused);
  assert.equal(paused.name, "Work");
  assert.equal(paused.state, "paused");
  assert.equal(requests.length, 1);
  assert.equal((await replacement.edit("copilot", paused.id, "resume")).paused, false);
  await tick();
  assert.equal(requests.length, 2);
});

test("a rename keeps balances and order without a request, and a late inventory cannot undo it", async t => {
  const { api, ctx, first, events, requests } = fixture(t);
  await api.open("copilot");
  await tick();
  const before = api.snapshot("copilot").rows;
  const nativeActive = ctx.integration.connection.active;
  const late = Promise.withResolvers();
  ctx.integration.connection.active = () => late.promise;
  const reopening = api.open("copilot");
  await tick();
  ctx.integration.connection.active = nativeActive;
  events.length = requests.length = 0;
  assert.equal((await api.edit("copilot", before[0].id, "rename", "Work")).ok, true);
  late.resolve(first);
  await reopening;
  await tick();
  assert.deepEqual(requests, []);
  assert.ok(events.length);
  for (const { rows, loading } of events) {
    assert.equal(loading, false);
    assert.deepEqual(rows.map(r => [r.id, r.percentText]), before.map(r => [r.id, r.percentText]));
  }
  assert.deepEqual(api.snapshot("copilot").rows, [{ ...before[0], name: "Work" }, before[1]]);
});

test("a Cursor row can be renamed without gaining Copilot pause controls or changing native labels", async t => {
  const { api, create, cursor, activations, preferences } = fixture(t);
  const { rows: [row] } = await api.open("cursor");
  assert.equal(row.canRename, true);
  assert.equal(row.editable, false);
  assert.equal((await api.edit("cursor", row.id, "pause")).ok, false);
  assert.equal((await api.edit("cursor", row.id, "rename", "  Main  ")).name, "Main");
  await tick();
  assert.equal(api.snapshot("cursor").zh.rows[0].name, "Main");
  assert.equal(await create().displayName("cursor", cursor), "Main");
  assert.equal(await api.displayName("copilot", cursor), "Green");
  assert.equal(cursor.label, "Green");
  assert.equal(preferences.size, 1);
  assert.deepEqual(activations, []);
});

test("Cursor account rows use the configured provider team header and cache by it", async t => {
  const { api, requests, teamHeaders } = fixture(t);
  teamHeaders["X-Cursor-Team-Id"] = " 887766 ";
  await api.open("cursor");
  await tick();
  assert.deepEqual(requests.map(url => url.searchParams.get("teamId")), ["887766"]);
  assert.equal(api.snapshot("cursor").rows[0].percentText, "40.00%");
  await api.open("cursor");
  await tick();
  assert.equal(requests.length, 1);
  teamHeaders["X-Cursor-Team-Id"] = "998877";
  await api.open("cursor");
  await tick();
  assert.deepEqual(requests.map(url => url.searchParams.get("teamId")), ["887766", "998877"]);
});

test("a provider override cannot change other logins or block switching to one without matching metadata", async t => {
  const { api, ctx, connections, logins, requests, activations, replies } = fixture(t);
  const lookups = [];
  ctx.provider.get = async ({ providerID }) => {
    lookups.push(providerID);
    return { data: { headers: { "X-Cursor-Team-Id": "111" } } };
  };
  await api.open("cursor");
  await tick();
  assert.deepEqual(lookups, ["grokbuild"]);
  assert.equal(requests[0].searchParams.get("teamId"), "111");

  const other = oauth("other", "Orange");
  connections.cursor.push(other);
  logins.other = { type: "oauth", access: "h." + Buffer.from('{"sub":"other-user"}').toString("base64url") + ".s",
    metadata: { teamId: 222 } };
  replies["cursor.com"] = init => {
    const second = init.headers.Cookie.includes("other-user");
    if (second && requests.at(-1).searchParams.get("teamId") !== "222") return new Response("", { status: 403 });
    return plan(second ? 7800 : 2600);
  };
  await api.open("cursor");
  await tick();
  assert.deepEqual(requests.slice(1).map(url => url.searchParams.get("teamId")).sort(), ["12", "222"]);
  const { rows } = api.snapshot("cursor");
  assert.equal(rows[0].name, "Orange");
  assert.equal(rows[0].percentText, "78.00%");
  assert.equal((await api.select("cursor", rows[0].id)).ok, true);
  assert.deepEqual(activations, [{ credentialID: "other" }]);
  await api.open("cursor");
  await tick();
  assert.equal(api.snapshot("cursor").rows[0].active, true);
  assert.equal(requests.length, 3);
  assert.deepEqual(lookups, ["grokbuild"]);
  delete logins.other.metadata;
  replies["cursor.com"] = () => plan(3700);
  await api.open("cursor");
  await tick();
  assert.equal(requests.at(-1).searchParams.has("teamId"), false);
});

test("canonical and invalid overrides do not spend additional reads against the same scope", async t => {
  const { api, teamHeaders, requests } = fixture(t);
  for (const header of ["12", " 0012 ", "0", "-1", "999999999999999999999", "wrong", "1e2", "0x2a", ""]) {
    teamHeaders["x-cursor-team-id"] = header;
    await api.open("cursor");
    await tick();
  }
  assert.deepEqual(requests.map(url => url.searchParams.get("teamId")), ["12"]);
});

test("a stalled provider lookup cannot stall a row or override it after the fallback read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { api, ctx, requests } = fixture(t);
  const registry = Promise.withResolvers();
  ctx.provider.get = () => registry.promise;
  await api.open("cursor");
  await tick();
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(api.snapshot("cursor").loading, false);
  registry.resolve({ data: { headers: { "x-cursor-team-id": "777" } } });
  await tick();
  assert.deepEqual(requests.map(url => url.searchParams.get("teamId")), ["12"]);
});

test("reuse readings for the same raw snapshot and reject a late response after provider metadata changes", async t => {
  const { api, logins, requests, cursor, replies } = fixture(t);
  const pending = Promise.withResolvers();
  replies["cursor.com"] = () => pending.promise;
  const { rows } = await api.open("cursor");
  await tick();
  await api.open("cursor");
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(rows[0].editable, false);
  assert.equal((await api.edit("cursor", rows[0].id, "pause")).ok, false);
  logins[cursor.id].metadata.teamID = 34;
  replies["cursor.com"] = () => plan(4200);
  await api.open("cursor");
  await tick();
  pending.resolve(plan(9000));
  await tick();
  assert.equal(api.snapshot("cursor").rows[0].percentText, "42.00%");
  assert.equal(api.snapshot("cursor").rows.length,1);
  assert.equal(api.snapshot("cursor").rows[0].id,rows[0].id);
  await api.open("cursor");
  await tick();
  assert.deepEqual(requests.map(url => url.searchParams.get("teamId")), ["12", "34"]);
  await api.open("cursor", true);
  await tick();
  assert.equal(requests.length, 3);
});

test("a rejected login cannot be selected and unloading stops pending updates", async t => {
  const { api, activations, replies, events } = fixture(t);
  replies["api.github.com"] = () => new Response("test server error", { status: 401 });
  const { rows } = await api.open("copilot");
  await tick();
  assert.equal((await api.select("copilot", rows[1].id)).ok, false);
  assert.deepEqual(activations, []);
  const pending = Promise.withResolvers();
  replies["cursor.com"] = () => pending.promise;
  await api.open("cursor");
  await tick();
  const count = events.length;
  api.dispose();
  pending.resolve(plan(9000));
  await tick();
  assert.equal(events.length, count);
  assert.equal((await api.select("copilot", rows[1].id)).ok, false);
});

test("an old inventory response cannot restore the former active login", async t => {
  const { api, ctx, first } = fixture(t);
  const { rows } = await api.open("copilot");
  await tick();
  const nativeActive = ctx.integration.connection.active;
  const late = Promise.withResolvers();
  ctx.integration.connection.active = () => late.promise;
  const reopening = api.open("copilot");
  await tick();
  ctx.integration.connection.active = nativeActive;
  assert.ok((await api.select("copilot", rows[1].id)).ok);
  late.resolve(first);
  await reopening;
  const selected = api.snapshot("copilot").rows.filter(row => row.active);
  assert.deepEqual(selected.map(r => r.id), [rows[1].id]);
});

test("list-only hosts can view personal accounts without storage or native identifiers", async t => {
  const { api, ctx, first, second, connections } = fixture(t);
  delete ctx.storage;
  delete ctx.integration.get;
  ctx.integration.list = async () => ({
    location: {},
    data: [{ id: "unrelated", connections: [second] }, { id: github, connections: connections[github] }],
  });
  first.label = first.id;
  second.label = "Bearer fixture-value";
  const list = await api.open("copilot");
  assert.doesNotMatch(JSON.stringify(list), /native-|fixture-value/);
  assert.equal(list.total, 2);
  assert.ok(list.rows.every(row => !row.editable && !row.canRename));
  assert.equal((await api.edit("copilot", list.rows[0].id, "rename", "New")).ok, false);
});
