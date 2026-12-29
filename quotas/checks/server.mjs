import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as immediate, setTimeout as wait } from "node:timers/promises";
import { on, EventEmitter } from "node:events";
import plugin from "../server.js";
import { createQuotaPlugin } from "../service.mjs";
import { mergeReadings, PROVIDERS } from "../readings.mjs";
import { nextReadAt } from "../live.mjs";

const tick = () => wait(0);
const account = "fixture-account";
const copilot = access => ({ type: "oauth", access });
const token = ["a", Buffer.from('{"sub":"example"}').toString("base64url"), "b"].join(".");
const limits = { account_id: account, rate_limit: { primary_window: { used_percent: 30 } } };
const premium = n => Response.json({ quota_snapshots: { premium_interactions: { percent_remaining: n } } });

async function mount(profile, { emit = () => {}, events, register } = {}) {
  let rpc;
  const server = createQuotaPlugin({
    display: value => value, logins: async () => ({}), makeAccounts: () => ({dispose(){}}),
    readers: () => ({ async readActive(_, send, keys) {
      for (const key of keys) send(key, {disconnected:true});
    } }),
    ...profile,
  });
  const stop = await server.setup({
    rpc: { async register(_, methods) {
      rpc = methods;
      return register ? register() : {events:{async emit(name, view){emit(name,view);}}, async dispose(){}};
    } },
    session: { async hook(){return {async dispose(){}};} },
    event: { async *subscribe({signal}) {
      if (events) for await (const [event] of on(events, "update", {signal})) yield event;
    } },
  });
  return {rpc, stop};
}

async function fixture(t, profile, emit, events) {
  const {rpc, stop} = await mount(profile, {emit, events});
  t.after(stop);
  return rpc;
}

test("idle quota timers do not hold the service process open", async t => {
  const intervals = [];
  const timeouts = [];
  const interval = globalThis.setInterval, timeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setInterval", (...args) => {
    const handle = interval(...args);
    intervals.push(handle);
    return handle;
  });
  t.mock.method(globalThis, "setTimeout", (...args) => {
    const handle = timeout(...args);
    timeouts.push(handle);
    return handle;
  });
  const { rpc, stop } = await mount({ id: "test.idle-timers", pollMs: { cursor: 5000 } });
  try {
    await rpc.view({});
    await immediate();
    assert.ok(intervals.length > 0);
    assert.ok(timeouts.length > 0);
    for (const timer of [...intervals, ...timeouts]) assert.equal(timer.hasRef(), false);
  } finally { await stop(); }
});

async function host(t, identities = [], provider = null, overrides = {}, cursorIds = ["cursor"]) {
  const events = new EventEmitter();
  const updates = [];
  const hooks = {};
  const requests = [];
  const urls = [];
  const logins = {
    "github-copilot": copilot("fixture-a"),
    cursor: { type: "oauth", access: token },
    openai: { type: "oauth", access: "fixture-ai", metadata: { accountID: account } },
  };
  Object.assign(logins, overrides);
  const replies = {
    "api.github.com": () => premium(60),
    "cursor.com": () => Response.json({ individualUsage: { overall: { enabled: true, remaining: 33, limit: 100 } } }),
    "chatgpt.com": () => Response.json(limits),
  };
  const fetch = globalThis.fetch;
  globalThis.fetch = async url => {
    urls.push(String(url));
    const domain = new URL(url).hostname;
    requests.push(domain);
    return replies[domain]();
  };
  t.after(() => { globalThis.fetch = fetch; });
  let rpc;
  const providerGet = typeof provider === "function" ? provider
    : provider ? async ({ providerID }) => ({ data: providerID === "cursor" ? provider : {} })
    : null;
  const dispose = await plugin.setup({
    ...(providerGet ? { provider: { get: providerGet } } : {}),
    integration: {
      async get({ integrationID: id }) {
        const connections = id === "cursor" ? cursorIds.map(id => ({ id, type: "credential", method: "oauth" })) : [];
        return { data: { id, connections } };
      },
      connection: {
        async active(id) {
          const selected = id === "cursor" ? cursorIds[0] : id;
          return logins[selected] && { id: selected, type: "credential", method: "oauth", experimental: identities.includes(id) ? { identity: "external" } : undefined };
        },
        async resolve(connection) { return logins[connection.id]; },
      },
    },
    rpc: { async register(definition, methods) {
      assert.deepEqual(Object.keys(definition.methods), ["view", "refresh", "accounts", "select", "edit", "signIn", "remove"]);
      rpc = methods;
      return { events: { async emit(_, value) { updates.push(value); } }, async dispose() {} };
    } },
    session: { async hook(name, fn) { hooks[name] = fn; return { async dispose() { delete hooks[name]; } }; } },
    event: { async *subscribe({ signal }) {
      for await (const [event] of on(events, "update", { signal })) yield event;
    } },
  });
  t.after(dispose);
  const switchTo = async integrationID => {
    events.emit("update", { type: "credential.switched", data: { integrationID } });
    await tick();
  };
  await rpc.view();
  await tick();
  return { logins, replies, requests, urls, rpc, hooks, switchTo, updates, events, last: () => updates.at(-1) };
}

test("an unopened Location does not poll on a switch meant for watched projects", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_800_000_000_000 });
  const events = new EventEmitter();
  let reads = 0;
  const rpc = await fixture(t, { id: "test.idle-project", locationScoped: true,
    readers: () => ({ async readActive() { reads++; } }),
  }, undefined, events);
  events.emit("update", { type: "credential.switched", data: { integrationID: "cursor" } });
  await immediate();
  t.mock.timers.tick(400);
  await immediate();
  assert.equal(reads, 0);
  await rpc.view();
  await immediate();
  assert.equal(reads, 1);
});

test("a Location owns its quota cards and account rows, even when another is waiting", async t => {
  const calls = [];
  const pending = Promise.withResolvers();
  const original = globalThis.fetch;
  globalThis.fetch = async url => {
    const scope = new URL(url).searchParams.get("teamId");
    calls.push(scope);
    if (scope === "111") await pending.promise;
    const remaining = scope === "111" ? 10 : 70;
    return Response.json({ individualUsage: { overall: { enabled: true, remaining, limit: 100 } } });
  };
  t.after(() => { globalThis.fetch = original; });
  const location = async (directory, scope) => {
    const connection = { type: "credential", method: "oauth", id: "fixture", label: "A" };
    const updates = [];
    let rpc;
    t.after(await plugin.setup({
      location: { directory },
      provider: { get: async ({providerID}) => ({
        data: { headers: { "x-cursor-team-id": providerID === "grokbuild" ? scope : "999" } },
      }) },
      integration: {
        get: async () => ({ data: { id: "cursor", connections: [connection] } }),
        connection: {
          active: async id => id === "cursor" ? connection : undefined,
          resolve: async () => ({ type: "oauth", access: token }),
        },
      },
      session: { async hook() { return { async dispose() {} }; } },
      event: { async *subscribe() {} },
      rpc: { async register(_, methods) {
        rpc = methods;
        return { events: { async emit(_, value) { updates.push(value); } }, async dispose() {} };
      } },
    }));
    return { rpc, updates, percent: async () => (await rpc.view()).providers.find(row => row.key === "cursor").meters[0].percent };
  };

  const a = await location("/first", "111"), b = await location("/second", "222");
  const matching = await location("/third", "111");
  try {
    await a.rpc.view();
    await immediate();
    await Promise.all([b.rpc.view(), matching.rpc.view()]);
    await immediate();
    assert.deepEqual(calls, ["111", "222"]);
    assert.equal(await b.percent(), 70);
  } finally {
    pending.resolve();
    await immediate();
  }
  assert.equal(await a.percent(), 10);
  assert.equal(await matching.percent(), 10);
  assert.equal(await b.percent(), 70);
  const left = await a.rpc.accounts({ provider: "cursor" });
  const right = await b.rpc.accounts({ provider: "cursor" });
  await immediate();
  assert.notEqual(left.boot, right.boot);
  assert.ok([left, right, ...a.updates, ...b.updates].every(u => u.locationScoped === true));
  assert.equal(a.updates.at(-1).rows[0].percentText, "10.00%");
  assert.equal(b.updates.at(-1).rows[0].percentText, "70.00%");
  assert.equal((await b.rpc.select({provider: "cursor", id: left.rows[0].id})).ok, false);
  assert.deepEqual(calls, ["111", "222", "111", "222"]);
});

test("Cursor quota reads x-cursor-team-id from the provider headers", async t => {
  const { urls, last } = await host(t, [], { headers: { "X-Cursor-Team-Id": " 887766 " } });
  assert.ok(urls.includes("https://cursor.com/api/usage-summary?teamId=887766"));
  assert.equal(last().providers[1].status, "ready");
});

test("Grok Build reads its own provider once and keeps the cursor credential integration", async t => {
  const queries = [];
  const { urls, last } = await host(t, [], async query => {
    queries.push(query);
    return { data: { headers: { "x-cursor-team-id": "\t 887766 \n" } } };
  }, { cursor: { type: "oauth", access: token, metadata: { teamID: 42 } } });
  assert.deepEqual(queries, [{ providerID: "grokbuild" }]);
  assert.deepEqual(urls.filter(url => url.startsWith("https://cursor.com/")),
    ["https://cursor.com/api/usage-summary?teamId=887766"]);
  assert.deepEqual(last().providers.map(card => card.status), ["ready", "ready", "ready"]);
});

const cursorFallbackProviders = [
  ["absent", undefined],
  ["throwing", () => { throw Error("provider registry unavailable"); }],
  ["empty", () => ({ data: {} })],
  ["null", () => ({ data: null })],
  ["blank", () => ({ data: { headers: { "x-cursor-team-id": "   " } } })],
  ["malformed", () => ({ data: { headers: { "x-cursor-team-id": "bad team" } } })],
  ["non-string", () => ({ data: { headers: { "x-cursor-team-id": null } } })],
  ["duplicated", () => ({ data: { headers: { "X-Cursor-Team-Id": "111", "x-cursor-team-id": "222" } } })],
  ["non-decimal", () => ({ data: { headers: new Headers({ "X-Cursor-Team-Id": "1e2" }) } })],
];
for (const [name, provider] of cursorFallbackProviders) {
  test(`Cursor falls back to credential team metadata when the provider header is ${name}`, async t => {
    const { urls, last } = await host(t, [], provider, {
      cursor: { type: "oauth", access: token, metadata: { teamID: 42 } },
    });
    assert.deepEqual(urls.filter(url => url.startsWith("https://cursor.com/")),
      ["https://cursor.com/api/usage-summary?teamId=42"]);
    assert.deepEqual(last().providers.map(card => card.status), ["ready", "ready", "ready"]);
  });
}

test("a global Grok Build header never overrides another saved connection, even after switching", async t => {
  const ids = ["cursor", "second"];
  const login = (sub, teamID) => ({ type: "oauth", metadata: { teamID },
    access: "h." + Buffer.from(JSON.stringify({ sub })).toString("base64url") + ".s" });
  const { urls, switchTo, last } = await host(t, [], { headers: { "x-cursor-team-id": "111" } },
    { cursor: login("issuer|first", 111), second: login("issuer|second", 222) }, ids);
  ids.reverse();
  await switchTo("cursor");
  await wait(425);
  assert.deepEqual(urls.filter(url => url.startsWith("https://cursor.com/")), [
    "https://cursor.com/api/usage-summary?teamId=111", "https://cursor.com/api/usage-summary?teamId=222",
  ]);
  assert.equal(last().providers[1].status, "ready");
  assert.doesNotMatch(JSON.stringify(last()), /scopeKey|teamId|issuer/);
});

test("a failed refresh may reuse a reading only within the same effective scope", async t => {
  const headers = new Headers({ "X-Cursor-Team-Id": "111" });
  const { replies, rpc, last } = await host(t, [], { headers });
  const current = () => last().providers[1];
  assert.equal(current().meters[0].percent, 33);
  replies["cursor.com"] = () => new Response("", { status: 500 });
  headers.set("X-Cursor-Team-Id", "00111");
  await rpc.refresh();
  await tick();
  assert.ok(current().stale);
  assert.equal(current().meters[0].percent, 33);
  headers.set("X-Cursor-Team-Id", "222");
  await rpc.refresh();
  await tick();
  assert.notEqual(current().status, "ready");
  assert.doesNotMatch(JSON.stringify(current()), /33\.00%/);
});

test("a slow Copilot response cannot overwrite a newer account or blank other providers", async t => {
  const { rpc, logins, replies, requests, switchTo, last, updates } = await host(t);
  assert.deepEqual(last().providers.map(p => p.status), ["ready", "ready", "ready"]);
  const pending = Promise.withResolvers();
  replies["api.github.com"] = () => pending.promise;
  await rpc.refresh();
  await tick();
  const other = last().providers.slice(1);
  requests.length = 0;
  logins["github-copilot"] = copilot("fixture-b");
  replies["api.github.com"] = () => premium(12);
  await switchTo("github-copilot");
  await switchTo("github-copilot");
  assert.deepEqual(last().providers.slice(1), other);
  assert.equal(last().providers[0].meters[0].percent, null);
  assert.doesNotMatch(JSON.stringify(last()), /60\.00%/);
  await wait(425);
  pending.resolve(premium(99));
  await tick();
  assert.deepEqual(requests, ["api.github.com"]);
  assert.equal(last().providers[0].meters[0].percent, 12);
  assert.deepEqual(last().providers.slice(1), other);
  assert.doesNotMatch(JSON.stringify(updates), /fixture|accountKey|credential/);
});

test("a fast source refreshes quietly, expires on the original deadline and cannot stall its peers", async t => {
  const now = 1800000000000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const calls = [], pushes = [];
  const waitForEnd = Promise.withResolvers();
  const rpc = await fixture(t, {
    id: "test.deadline", pollMs: {cursor: 15000},
    readers: () => ({ async readActive(logins, deliver, keys) {
      calls.push(keys);
      if (calls.length > 2) await waitForEnd.promise;
      for (const k of keys) deliver(k, { percent: 50, percentText: k === "cursor" ? "$10.00" : "50%",
        tone: "normal", ...(k === "cursor" ? { freshUntil:now + 30000, validUntil:now + 45000, expiryError:"Expired" } : {}) });
    } }),
  }, (_, view) => pushes.push(view));
  await rpc.view(); await immediate();
  const start = pushes.length;
  t.mock.timers.tick(15000); await immediate();
  assert.equal(pushes.at(-1).providers[1].stale, "");
  t.mock.timers.tick(15000); await immediate();
  assert.ok(pushes.at(-1).providers[1].stale);
  assert.match(pushes.at(-1).summary.map(p => p.text).join(""), /~\$10\.00/);
  t.mock.timers.tick(15000); await immediate();
  assert.deepEqual(calls, [["copilot","cursor","openai"],["cursor"],["cursor"]]);
  assert.ok(pushes.slice(start).every(v => !v.refreshing));
  assert.deepEqual(pushes.at(-1).providers.map(p => p.status), ["ready", "error", "ready"]);
  assert.doesNotMatch(JSON.stringify(pushes.at(-1)), /\$10\.00/);
  // A client heartbeat during the outstanding read must not queue another
  // pass or turn a background check into a visible manual refresh.
  await rpc.view();
  waitForEnd.resolve(); await immediate();
  assert.equal(calls.length, 3);
  assert.ok(pushes.slice(start).every(v => !v.refreshing));
  assert.doesNotMatch(JSON.stringify(await rpc.view()), /\$10\.00/);
  // The next passive view may find the read finished just before the next
  // timer tick. Reconnect immediately without changing the global indicator.
  await immediate();
  assert.deepEqual(calls.slice(3), [["cursor"]]);
  assert.ok(pushes.slice(start).every(v => !v.refreshing));
  assert.equal((await rpc.refresh()).refreshing, true);
  await immediate();
  assert.deepEqual(calls.at(-1), ["copilot", "cursor", "openai"]);
  assert.equal(pushes.at(-1).refreshing, false);
});

for (const replace of [false, true]) test(`one fast poller survives a ${replace ? "changed" : "matching"} service revision`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1800000000000 });
  const calls = [], pushes = [], old = Promise.withResolvers();
  const id = `test.reload.${replace}`;
  async function start(rev) {
    const {rpc, stop:detach} = await mount({
      id, revision: () => rev, linger: 15000, pollMs: {cursor:2000},
      readers: () => ({ async readActive(_, send, keys) {
        if (keys.includes("cursor")) calls.push(rev);
        if (replace && rev === 1 && calls.length === 1) await old.promise;
        for (const k of keys) send(k, {percent: 50, percentText: `${rev}0%`});
      } }),
    }, {emit: (_, view) => pushes.push(view)});
    const {boot} = await rpc.view(); await immediate();
    return {boot,detach};
  }
  const first = await start(1);
  first.detach();
  const second = await start(replace ? 2 : 1);
  t.after(() => { second.detach(); t.mock.timers.tick(15001); });
  assert.equal(first.boot === second.boot, !replace);
  const before = pushes.length;
  old.resolve(); await immediate();
  calls.length = 0;
  for (let i = 0; i < 8; i++) { t.mock.timers.tick(2000); await immediate(); }
  assert.deepEqual(calls, Array(8).fill(replace ? 2 : 1));
  assert.ok(pushes.slice(before).every(v => v.boot === second.boot));
});

test("custom account lists sort RPCs and progress by percentage without changing the inventory", async t => {
  const provider = "cursor", updates = [];
  const rows = [
    { id:"unknown", percent:0, percentText:"-", state:"loading" },
    { id:"active", active:true, percent:20, amount:"$200", state:"ready" },
    { id:"cached", percent:80, amount:"$80", cached:true, state:"loading" },
    { id:"empty", percent:0, percentText:"0%", state:"ready" },
    { id:"free", percent:100, percentText:"∞" },
    { id:"full", percent:100, percentText:"100%" },
  ];
  const ids = list => list.rows.map(r => r.id);
  const rpc = await fixture(t, {
    id:"test.percentage", localize:value => ({...value}),
    makeAccounts:({emit}) => ({
      dispose(){},
      open(){
        emit({provider, rows, version:1});
        return {provider, version:2, rows:rows.map(r => r.id==="cached" ? {...r,percent:5,state:"ready",cached:false} : r)};
      },
    }),
  }, (name, list) => { if(name==="accounts") updates.push(list); });
  const list = await rpc.accounts({provider});
  assert.deepEqual(ids(updates[0]), ["free","full","cached","active","empty","unknown"]);
  assert.deepEqual(ids(list), ["free","full","active","cached","empty","unknown"]);
  assert.equal(list.rows[2].active,true);
  assert.equal(rows[0].id,"unknown");
});

test("adding a read-only balance card cannot expose account actions", async t => {
  const provider = "usage-only";
  const calls = [];
  const rpc = await fixture(t, {
    id: "test.read.only",
    makeAccounts: () => ({
      dispose() {},
      async select(key) { calls.push(key); return {ok:true}; },
    }),
  });
  PROVIDERS.push(provider);
  try {
    assert.equal((await rpc.select({provider, id:"row"})).ok, false);
    assert.deepEqual(calls, []);
  } finally {
    PROVIDERS.pop();
  }
});

test("the public adapter exposes local sign-in and rejects unknown connections", async t => {
  const {rpc} = await host(t);
  assert.equal((await rpc.view()).accountSignIn, true);
  assert.equal((await rpc.signIn({provider:"cursor",stage:"begin",id:"unknown"})).ok, false);
  assert.equal((await rpc.remove({provider:"cursor",stage:"prepare",id:"example",scope:"local"})).ok,false);
});

test('removal requires the separate confirmation stage and never shares the normal selection path',async t=>{
  const received=[];
  const rpc = await fixture(t, {id:'test.removal',
    makeAccounts:()=>({dispose(){},select:assert.fail,snapshot:()=>({rows:[]}),
      async remove(provider,input){received.push([provider,input]);return {ok:true}}})});
  for(const data of [{stage:'confirm',ticket:'draft'},{stage:'confirm',ticket:'draft',confirmed:'yes'},
    {stage:'confirm',ticket:'draft',confirmed:true,id:'x'},{stage:'prepare',id:'x',scope:'all'}]){
    assert.equal((await rpc.remove({provider:'cursor',...data})).ok,false);
  }
  assert.equal(received.length,0);
  const yes=await rpc.remove({provider:'cursor',stage:'confirm',ticket:'draft',confirmed:true,extra:'ignored'});
  assert.deepEqual(received,[['cursor',{stage:'confirm',ticket:'draft',confirmed:true}]]);
  assert.deepEqual(yes.list,{rows:[]});
});

test("optional sign-in receives only the allowed fields, independent of account lists", async t => {
  const calls = [];
  let reads = 0;
  const rpc = await fixture(t, {
    id:"test.signIn", primary:"zh",
    runtime:()=>({build:"fixture"}),
    makeAccounts:()=>({dispose(){},async signIn(provider, request){calls.push([provider, request]); return {ok:true};}}),
    readers:()=>({async readActive(_, send, keys){reads++;for(const key of keys) send(key,{disconnected:true});}}),
  });
  const inspection = await rpc.view({inspect:true}); await immediate();
  assert.deepEqual(inspection,{boot:inspection.boot,accountSignIn:true,build:"fixture"});
  assert.equal(reads,0);
  assert.equal((await rpc.view()).accountSignIn,true);
  await immediate(); assert.equal(reads,1);
  for(const input of [{provider:"openai-api",stage:"begin"},{provider:"cursor",stage:"begin",id:""},
      {provider:"cursor",stage:"other"},{provider:"cursor",stage:"complete"},{provider:"copilot",stage:"cancel",id:"row",ticket:"ticket"},
      {provider:'cursor',stage:'check'},{provider:'cursor',stage:'check',ticket:'t',id:'row'},
      {provider:'copilot',stage:'check',ticket:'t'}]) {
    assert.equal((await rpc.signIn(input)).ok,false);
  }
  assert.equal(calls.length,0);
  for (const request of [{stage:"begin"},{stage:"begin",id:"row"},{stage:"complete",ticket:"ticket"},{stage:"cancel",ticket:"ticket"}]) {
    assert.equal((await rpc.signIn({provider:"copilot", ...request, extra:"ignore"})).ok,true);
    assert.deepEqual(calls.at(-1),["copilot",request]);
  }
  for (const request of [{stage:'begin',id:'row'}]) {
    assert.ok((await rpc.signIn({provider:'cursor',...request,key:'ignored',selectedAt:1,proof:'ignored'})).ok);
    assert.deepEqual(calls.at(-1),['cursor',request]);
  }
});

test('account change checks refresh open lists without forcing a quota poll',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1800000000000});
  const pushed=[];let metadata=1,seen=1,checks=0,reads=0,opened=false;
  const rpc = await fixture(t, {id:'test.accountChanges',
    readers:()=>({async readActive(_logins,send,keys){reads++;for(const key of keys)send(key,{disconnected:true});}}),
    makeAccounts:({emit})=>({dispose(){},open:async()=>{opened=true;return {boot:'synthetic',provider:'cursor',version:1,rows:[]}},
      checkChanges(){checks++;if(opened&&seen!==metadata){seen=metadata;emit({provider:'cursor',version:metadata,rows:metadata===2?[{id:'row',available:false}]:metadata===3?[{id:'row',available:true}]:[]});}}})}, (event, data) => { if (event === "accounts") pushed.push(data); });
  await rpc.view();await immediate();await rpc.accounts({provider:'cursor'});assert.equal(reads,1);
  for(metadata=2;metadata<=4;metadata++){t.mock.timers.tick(15000);await immediate();}
  assert.equal(checks,3);assert.equal(reads,1);assert.deepEqual(pushed.map(p=>p.rows[0]?.available),[false,true,undefined]);
});

test('managed providers support optional display fields and default to shared removal',async t=>{
  const edits=[],removals=[];
  const rpc = await fixture(t, {id:'test.accountDefaultScope',
    makeAccounts:()=>({dispose(){},snapshot:()=>({rows:[]}),
      async edit(...input){edits.push(input);return {ok:true,shared:true}},
      async remove(...input){removals.push(input);return {ok:true,shared:true}}})});
  for(const provider of ['copilot','cursor','openai']){
    assert.ok((await rpc.edit({provider,id:'row',action:'gmid',value:'bot-id'})).ok);
    assert.deepEqual(edits.at(-1),[provider,'row','gmid','bot-id']);
    assert.ok((await rpc.remove({provider,id:'row',stage:'prepare'})).ok);
    assert.deepEqual(removals.at(-1),[provider,{stage:'prepare',id:'row',scope:'shared'}]);
    assert.equal((await rpc.remove({provider,id:'row',stage:'prepare',scope:'local'})).ok,false);
  }
});

test("live model hints must belong to the current login", async t => {
  const { hooks, last, switchTo, requests } = await host(t);
  const header = access => hooks["http.response"]({
    request: { headers: new Headers({ authorization: "Bearer " + access }) },
    response: { headers: new Headers({ "x-quota-snapshot-premium_interactions": "ent=100&rem=42&totRem=42" }) },
  });
  header("unrelated");
  assert.equal(last().providers[0].meters[0].percent, 60);
  header("fixture-a");
  assert.equal(last().providers[0].meters[0].percent, 42);
  const socket = { sessionID: "example", kind: "chat" };
  hooks["experimental.ws.handshake"]({ ...socket, headers: { authorization: "Bearer fixture-ai" } });
  const push = used_percent => hooks["experimental.ws.receive"]({ ...socket,
    frame: JSON.stringify({ type: "codex.rate_limits", rate_limits: { primary: { used_percent } } }) });
  push(82);
  assert.equal(last().providers[2].meters[0].percent, 18);
  assert.equal(requests.length, 3);
  await switchTo("openai");
  await wait(425);
  push(99);
  assert.equal(last().providers[2].meters[0].percent, 70);
});

test("a lost connection hides only the signed-out provider", async t => {
  const { logins, last, switchTo } = await host(t);
  delete logins.cursor;
  await switchTo("cursor");
  await wait(425);
  assert.deepEqual(last().providers.map(c => c.key), ["copilot", "openai"]);
});

test("a stale number never crosses a provider account, denial or reset", () => {
  const old = { cursor: { accountKey: "one", percent: 5, resetMs: 1234 } };
  const failure = { accountKey: "one", error: "offline" };
  const merge = (fields, now = 1200) => mergeReadings(old, { cursor: { ...failure, ...fields } }, now).cursor;
  assert.equal(merge({}).stale, true);
  assert.equal(merge({ accountKey: "two" }).percent, undefined);
  assert.equal(merge({ blocked: true }).percent, undefined);
  assert.equal(merge({}, 1234).percent, undefined);
});

test("Cursor turn polling has a minimum gap and a bounded delay", () => {
  assert.equal(nextReadAt({ now: 100_000, lastRead: 99_000 }), 159_000);
  assert.equal(nextReadAt({ now: 200_000, first: 90_000 }), 210_000);
});

test("shared logins are skipped and names never come from a request", async t => {
  const { requests, last, rpc } = await host(t, ["github-copilot", "openai"]);
  assert.deepEqual(requests, ["cursor.com"]);
  assert.deepEqual(last().providers.map(card => card.key), ["cursor"]);
  assert.equal((await rpc.select({ provider: "cursor", id: "native-id" })).ok, false);
  assert.deepEqual((await rpc.accounts({ provider: "openai" })).rows, []);
  assert.equal((await rpc.accounts({ provider: "openai-api" })).ok, false);
  assert.equal((await rpc.edit({ provider: "copilot", action: "select", id: "123" })).ok, false);
});

async function stamped(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
  const settle = async () => { for (let i = 0; i < 5; i++) await immediate(); };
  const access=(subject,iat)=>'fixture.'+Buffer.from(JSON.stringify({sub:subject,iat})).toString('base64url')+'.signed';
  const login = { id: "row", label: "Old", value: { access:access('issuer|user',1), metadata: { userID: "user", teamID: 1 } } };
  const state = { login, reads: [], updates: [] };
  let stamp = 1;
  state.rpc = await fixture(t, {
    id: "stamp-fixture", stamp: () => stamp,
    logins: async () => ({ cursor: structuredClone(login) }),
    readers: () => ({ async readActive(_logins, onCard, keys) {
      state.reads.push(...keys);
      for (const key of keys) onCard(key, key === "cursor" ? { percent: 60, percentText: "60.00%" } : { disconnected: true });
    } }),
    display: (reading, active) => ({ ...reading, displayName: active?.label }),
    makeAccounts: () => ({
      edit: async (_provider, _id, _action, name) => name ? { ok: true, name } : { ok: false },
      snapshot: provider => ({ provider, rows: [{ id: "used", active: true }, { id: "spare", active: false }] }),
      dispose() {},
    }),
  }, (_, view) => state.updates.push(view));
  await state.rpc.view();
  await settle();
  return Object.assign(state, { settle, access, async changed(edit) {
    state.updates.length = state.reads.length = 0;
    edit(login);
    stamp++;
    for (const ms of [15_000, 500, 350]) { t.mock.timers.tick(ms); await settle(); }
    return { cleared: state.updates.some(u => u.providers[0]?.loading), last: state.updates.at(-1).providers[0] };
  } });
}

test("same-subject labels, renewals and optional metadata reread in place; only another full subject clears the card", async t => {
  const m = await stamped(t);
  for (const edit of [login => { login.label = "New"; }, login => { login.value.access = m.access('issuer|user',2); },
    login=>{login.value.metadata.teamID=2;},login=>{login.value.metadata.userID='optional-display-id';},login=>{login.id='renewed-row';}]) {
    const { cleared, last } = await m.changed(edit);
    assert.equal(cleared, false);
    assert.deepEqual([last.name, last.meters[0].percentText], ["New", "60.00%"]);
    assert.deepEqual(m.reads, ["cursor"]);
  }
  assert.equal((await m.changed(login => { login.value.access=m.access('another-issuer|user',1); })).cleared, true);
  assert.deepEqual(m.reads, ["cursor"]);
});

test("an edit answers with the saved list and re-reads quota only for the account in use", async t => {
  const m = await stamped(t);
  const edit = (id, name) => m.rpc.edit({ provider: "cursor", id, action: "rename", name });
  m.reads.length = 0;
  assert.equal((await edit("spare", "New")).list.rows.length, 2);
  await m.settle();
  assert.deepEqual(m.reads, []);
  assert.deepEqual(await edit("used"), { ok: false });
  await edit("used", "New");
  await m.settle();
  assert.deepEqual(m.reads, ["cursor"]);
});

test("rotation retires live reply bindings without starting a refresh loop", async t => {
  const { hooks, requests, events, last } = await host(t);
  const emit = async credentialID => {
    events.emit("update", { type: "credential.updated", data: { integrationID: "github-copilot", credentialID } });
    await tick();
  };
  const reply = n => hooks["http.response"]({
    request: { headers: new Headers({ authorization: "Bearer fixture-a" }) },
    response: { headers: new Headers({ "x-quota-snapshot-premium_interactions": "ent=100&rem=" + n + "&totRem=" + n }) },
  });
  await emit("unrelated");
  reply(38);
  assert.equal(last().providers[0].meters[0].percent, 38);
  await emit("github-copilot");
  reply(10);
  assert.equal(last().providers[0].meters[0].percent, 38);
  assert.equal(requests.length, 3);
});

test("an independent Copilot reader failure cannot cancel a delayed Grok Build or ChatGPT reading", async t => {
  const slow = Promise.withResolvers(), updates = [];
  const rpc = await fixture(t, {
    id:"test.separate",independent:true,
    logins: async (_, keys) => {
      if (keys[0] === "copilot") throw Error("private backend detail");
      return {};
    },
    readers: () => ({ async readActive(_,deliver,[key]){
      await slow.promise;
      deliver(key,{percent:73,percentText:"73%",tone:"normal"});
    }}),
  }, (_, view) => updates.push(view));
  await rpc.view();
  await immediate();
  slow.resolve();
  await immediate();
  assert.deepEqual(updates.at(-1).providers.map(p=>p.status), ["error","ready","ready"]);
  assert.doesNotMatch(JSON.stringify(updates), /private backend detail/);
});

test("a picker failure does not swallow this switch or any later provider changes", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"], now:1_800_000_000_000});
  const events = new EventEmitter(), calls = [], updates = [];
  let fail = true;
  const rpc = await fixture(t, {
    id: "test.switches", independent: true,
    makeAccounts: () => ({dispose(){}, nativeEvent() {
      if (fail) { fail = false; throw Error("picker closed"); }
    }}),
    readers: () => ({ async readActive(_,send,[key]) {
      calls.push(key);
      send(key, {percent:42,percentText:"42%",tone:"normal"});
    }}),
  }, (_,view) => updates.push(view), events);
  await rpc.view();
  await immediate();
  for (const key of ["copilot", "cursor", "openai"]) {
    calls.length = 0;
    const peers = view => view.providers.filter(p => p.key !== key);
    const before = peers(updates.at(-1));
    const count = updates.length;
    events.emit("update", { type:"credential.switched", data:{integrationID:key === "copilot" ? "github-copilot" : key} });
    await immediate();
    t.mock.timers.tick(400);
    await immediate();
    assert.deepEqual(calls, [key]);
    for (const next of updates.slice(count)) assert.deepEqual(peers(next), before);
  }
});

for (const linger of [0,15000]) test(`repeated detach cannot retire a replacement location with linger ${linger}`, async t => {
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"], now:1_800_000_000_000});
  const updates = [];
  let registrationsClosed = 0, readersClosed = 0;
  const profile = {
    id:"test.detach."+linger, linger,
    makeAccounts: () => ({dispose(){ readersClosed++; }}),
  };
  const first = await mount(profile, {register: async () => ({
    events:{async emit(){}}, async dispose(){registrationsClosed++;}
  })});
  const second = await mount(profile, {emit: (_, view) => updates.push(view)});
  t.after(() => {second.stop();t.mock.timers.tick(linger+1);});
  first.stop();
  first.stop();
  t.mock.timers.tick(linger+1);
  await second.rpc.refresh();
  await immediate();
  assert.ok(updates.length > 0, "replacement still publishes quota updates");
  assert.equal(readersClosed,0);
  assert.equal(registrationsClosed,1);
  second.stop();
  t.mock.timers.tick(linger+1);
  assert.equal(readersClosed,1);
});

for (const stage of ["accounts","registration"]) test(`failed ${stage} setup releases the first listener and allows a clean retry`, async t => {
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:1_800_000_000_000});
  let attempts = 0;
  const updates = [];
  const fail = () => { throw Error("setup failed"); };
  const profile = {
    id:"test.retry."+stage,
    makeAccounts() {
      if (++attempts === 1 && stage === "accounts") fail();
      return {dispose(){}};
    },
  };
  await assert.rejects(mount(profile, {register: fail}), /setup failed/);
  const rpc = await fixture(t,profile,(_,view)=>updates.push(view));
  await rpc.refresh();
  await immediate();
  assert.equal(attempts,2);
  assert.ok(updates.length > 0, "only the successful location should receive events");
});

test("a pending registration cannot mask or stop an already connected location", async t => {
  const pending = Promise.withResolvers(), updates = [];
  const profile = {id:"test.overlap"};
  const first = mount(profile, {register: () => pending.promise});
  await immediate();
  const rpc = await fixture(t, profile, (_,view) => updates.push(view));
  await rpc.refresh();
  await immediate();
  const before = updates.length;
  pending.reject(Error("registration failed"));
  await assert.rejects(first, /registration failed/);
  await rpc.refresh();
  await immediate();
  assert.ok(before > 0, "a ready location should publish while its peer is pending");
  assert.ok(updates.length > before, "failure must not detach its peer");
});
