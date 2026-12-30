import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { sidebarReading } from "../lib/providers.mjs";
import { buildView } from "../view.mjs";

import * as actions from '../gui/actions.js';
import * as signin from '../gui/signin.js';
import * as snapshot from '../gui/snapshot.js';

const now = 1_800_000_000_000;
const view = (data, seq = 1, boot = "a", busy = false) => buildView(data, now, seq, boot, busy);
const readings = {
  copilot: sidebarReading({ percent: 81, unit: "AI Credits", used: 19, total: 100 }, now),
  cursor: sidebarReading({ percent: 44, unit: "USD", used: 56, total: 100 }, now),
  openai: sidebarReading({ percent: 70, windows: [
    { percent: 73, period: "5h", reset: now + 7_200_000 },
    { percent: 70, period: "7d", reset: now + 172_800_000 },
  ] }, now),
};
const disconnected = { disconnected: true };
const summaryText = snapshot => snapshot.summary.map(p => p.text).join("");

test("RPC exposes display fields only, even on failure", () => {
  const tag = "omitted-value";
  const snapshot = view({
    copilot: { ...readings.copilot, accountKey: tag, label: tag, name: tag, stale: true, staleError: tag },
    cursor: { blocked: true, error: tag },
    openai: { error: tag },
  });
  assert.doesNotMatch(JSON.stringify(snapshot), /omitted-value/);
  assert.doesNotMatch(JSON.stringify(view({ error: tag })), /omitted-value/);
  assert.match(snapshot.providers[0].stale, /Refresh failed/);
  assert.equal(snapshot.providers[1].status, "error");
  assert.equal(snapshot.providers[2].status, "error");
});

test("inactive providers are hidden in both views, with instructions for a fresh install", () => {
  const snapshot = view({ copilot: disconnected, cursor: disconnected, openai: readings.openai });
  assert.deepEqual(snapshot.providers.map(p => p.key), ["openai"]);
  assert.match(summaryText(snapshot), /70(\.00)?%/);
  assert.doesNotMatch(summaryText(snapshot), /73(\.00)?%/);
  assert.deepEqual(snapshot.providers[0].meters.map(m => m.label), ["5h", "7d"]);
  assert.deepEqual(snapshot.providers[0].meters.map(m => m.resetHint), ["Resets in 2h", "Resets in 2d"]);
  const empty = view({ copilot: disconnected, cursor: disconnected, openai: disconnected });
  assert.equal(empty.providers.length, 0);
  assert.match(empty.message, /Connect/);
});

test("an expired window removes the stale reading from both layouts", () => {
  const data = { ...readings, openai: { ...readings.openai, stale: true, readAt: now - 120_000 } };
  assert.match(view(data).providers[2].stale, /2m ago/);
  const after = buildView(data, now + 7_200_000);
  assert.equal(after.providers[2].status, "error");
  assert.doesNotMatch(JSON.stringify(after), /70\.00%|73\.00%/);
  assert.equal(data.openai.stale, true);
});

// Execute the shipped Desktop components with a minimal host. Track the rows
// declared by the components, independent of fonts and display scaling.
function windowPlugin(task) {
  const ui = new Proxy({}, {
    get(_, kind) {
      return (...args) => {
        const children = Array.isArray(args.at(-1)) ? args.pop() : [];
        const text = typeof args[0] === "string" ? args.shift() : undefined;
        return { kind, text, props: Object.assign({}, ...args), children };
      };
    },
  });
  const modules = { "@opencode/plugin": { defineWindow: define => define }, "@opencode/ui": ui,
    './actions':actions, './signin':signin, './snapshot':snapshot };
  for (const name of ["style", "accounts", "init"]) {
    const module = { exports: {} };
    const require = key => { assert(Object.hasOwn(modules, key), key); return modules[key] };
    const source = readFileSync(new URL(`../gui/${name}.js`, import.meta.url), "utf8");
    runInNewContext(source, { module, require, task }, { filename: `gui/${name}.js` });
    modules["./" + name] = module.exports;
  }
  return modules["./init"];
}

function height({ kind, props: p, children }) {
  if (Number.isFinite(p.h)) return p.h;
  if (kind === "text") return p.lineHeight;
  const contents = kind === "row" ? Math.max(0, ...children.map(height))
    : children.reduce((sum, c) => sum + height(c), 0) + Math.max(0, children.length - 1) * (p.gap || 0);
  return 2 * (p.py ?? p.pad ?? 0) + contents;
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => [node, ...node.children.flatMap(nodes)];
const byKey = (node, key) => nodes(node).find(item => item.props.key === key);

async function desktop(snapshot = view(readings), fixture = {}) {
  let event, accountEvent, connected, route, slot, version = 0, languageChanged, locale = "en";
  let dialog, opened, dispose, drawing = false, panelUpdates = 0;
  const store = new Map();
  const commands = new Map();
  let reply = fixture.reply || (() => ({ ok: true, json: { output: snapshot } }));
  const calls = [], targets = [];
  const requests = [], links = [], copies = [], notices = [];
  const services = {
    Server: {
      IsLive: () => true,
      CanWrite: () => !fixture.readOnly,
      RequestAsync: async (...args) => {
        requests.push(structuredClone(args));
        return fixture.request(...args);
      },
      OnEvent: key => {
        if (key === "rpc.quota.accounts") return { Connect(fn) {accountEvent=fn} };
        assert.equal(key, "rpc.quota.updated");
        return { Connect: fn => { event = fn } };
      },
      Connected: { Connect(fn) {connected=fn} },
      RpcAsync: async (id, method, input, options = {}) => {
        calls.push([id, method]);
        targets.push(options);
        return reply(method, input, options);
      },
    },
    Servers: { Current: () => fixture.server ?? "local" },
    Composer: { Directory: () => fixture.directory ?? "fixture" },
    Menu: { OpenAsync: async options => fixture.choose(options) },
    System: { Now: () => fixture.now ?? now, OpenExternal: url => links.push(url), CopyText: code => copies.push(code) },
    Dialog: {
      Open: (id, data) => { assert.equal(id, "accounts"); opened = data; },
      PromptAsync: async options => { services.Dialog.Close(); return fixture.prompt(options); },
      ConfirmAsync: async options => { services.Dialog.Close(); return fixture.confirm(options); },
      IsOpen: id => Boolean(opened && id === dialog.id),
      Close: () => { opened = null; dialog.onDismiss(); },
    },
    App: { RouteChanged: { Connect(fn) {route=fn} }, Locale: () => locale, LocaleChanged: { Connect: fn => { languageChanged = fn; } } },
    Toast: { Success: (...args) => notices.push(args), Error: (...args) => notices.push(args) },
    Store: {
      Value: (key, initial) => {
        store.set(key, initial);
        return { Get: () => store.get(key), Set: v => { store.set(key, v); version++; }, Version: () => version };
      },
    },
  };
  windowPlugin({ spawn: fn => Promise.resolve().then(fn), delay: fixture.delay || (() => {}), wait: fixture.wait })({
    GetService: name => services[name],
    Disposing: { Connect: fn => { dispose = fn; } },
    AddSlot: value => { slot = value },
    AddDialog: spec => { dialog = spec; },
    AddCommand: value => {
      commands.set(value.slash.name, value);
      return { Withdraw: () => { commands.delete(value.slash.name); } };
    },
    CreateSignal() {
      let observedByPanel = false;
      return {
        Version() { if (drawing) observedByPanel = true; return version; },
        Fire() { version++; if (observedByPanel) panelUpdates++; },
      };
    },
  });
  await tick();
  assert.equal(slot.at, "sidebar.section");
  assert.ok(commands.has("quota"));
  const frame = { reducedMotion: fixture.reducedMotion, Memo: (_key, _version, render) => render() };
  const render = () => {
    drawing = true;
    try { return slot.render(frame); } finally { drawing = false; }
  };
  return {
    render, calls, requests, links, copies, notices, dispose, panelUpdates: () => panelUpdates,
    dialog: () => opened && dialog.render(frame, { data: opened }),
    dismiss: services.Dialog.Close,
    cards: () => Array.from(render().children).filter(c => c.props.key?.startsWith("quota-card-")),
    targets, navigate: () => route?.(), reconnect: () => connected(true),
    send: (data, origin) => event({ data, ...origin }),
    sendAccounts: (data, origin) => accountEvent({ data, ...origin }),
    refresh: commands.get("quota").run,
    language: code => commands.get("quota-language").run(code),
    setHost: code => { locale = code; languageChanged(code); },
    respond: fn => { reply = fn },
  };
}

const oauth = "/api/integration/github-copilot/connect/oauth";
test('the terminal and Desktop use one set of named exports included in the package',()=>{
  const pkg=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
  const client=readFileSync(new URL('../tui.tsx',import.meta.url),'utf8');
  assert.equal(pkg.type,'module');assert.equal(pkg.exports['./tui'],'./quotas/tui.tsx');
  for(const [file,ns,keys] of [['signin',signin,['methods','run','cancel']],['snapshot',snapshot,['snapshots']],['actions',actions,['remove','removalError']]]){
    assert.ok(pkg.files.some(entry => [`quotas/gui/${file}.js`, 'quotas/gui/*.js', 'quotas/gui/', 'quotas/gui'].includes(entry)));assert.ok(!('default' in ns));
    assert.match(client,new RegExp(`import \\* as \\w+ from ["']\\./gui/${file}\\.js["']`));
    for(const key of keys)assert.ok(ns[key]);
  }
});

const device = { attemptID: "con_fixture", mode: "auto", instructions: "Enter code: TEST-ONLY",
  url: "https://github.com/login/device", time: { created: now, expires: now + 600000 } };
const ok = data => ({ ok: true, status: 200, json: { data } });
const rpc = output => ({ok:true,json:{output}});
const add = (host, provider = "copilot") => {
  if (!host.dialog()) byKey(host.render(), `quota-${provider}-list`).props.onPress();
  return byKey(host.dialog(), "quota-accounts-add")?.props.onPress();
};

test("a rejected row starts a labelled host attempt and uses a separate confirmation RPC", async () => {
  const stages = [], ticket = "test-ticket", label = "Temporary account", wait = Promise.withResolvers();
  const host = await desktop({...view(readings),accountSignIn:true}, {
    choose: ({items}) => items.find(i=>i.id === "relogin")?.id,
    request: verb => verb === "POST" ? ok(device) : wait.promise,
  });
  const account = {id:"row",name:"Existing",canRelogin:true,active:true,state:"error",detail:"Sign in again"};
  host.respond((method,input)=>{
    if(method === "accounts")return {ok:true,json:{output:{boot:"a",version:1,provider:"copilot",rows:[account]}}};
    assert.equal(method,"signIn"); stages.push(input);
    return {ok:true,json:{output:input.stage === "begin" ? {ok:true,ticket,label} : {ok:true}}};
  });
  byKey(host.cards()[0],"quota-copilot-list").props.onPress(); await tick();
  const operation=byKey(host.dialog(),"quota-account-row").props.onContextMenu({x:5,y:5}); await tick();
  assert.equal(host.requests[0][2].label,label);
  assert.match(byKey(host.dialog(),"quota-login-target").text,/Existing/);
  assert.doesNotMatch(JSON.stringify(host.dialog()),/Temporary account|test-ticket/);
  wait.resolve(ok({status:"complete"})); await operation; await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(stages)),[{provider:"copilot",stage:"begin",id:"row"},{provider:"copilot",stage:"complete",ticket}]);
  assert.match(host.notices.at(-1)[0],/Signed in again: Existing/);
  assert.doesNotMatch(JSON.stringify(host.notices),/TEST-ONLY|test-ticket/);
});

test("cancel a late association ticket without opening a browser or changing a row",async()=>{
  const wait=Promise.withResolvers(),stages=[];
  const host=await desktop({...view(readings),accountSignIn:true});
  host.respond((method,input)=>{
    if (method === 'accounts') return ok({});
    assert.equal(method,"signIn");stages.push(input);
    return input.stage === "begin" ? wait.promise : {ok:true,json:{output:{ok:true}}};
  });
  const flow=add(host,"cursor"); await tick(); host.dismiss();
  wait.resolve({ok:true,json:{output:{ok:true,ticket:"ticket",label:"temporary"}}});
  await flow;await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(stages)),[{provider:"cursor",stage:"begin"},{provider:"cursor",stage:"cancel",ticket:"ticket"}]);
  assert.deepEqual([host.links,host.requests,host.notices],[[],[],[]]);
});

test("an unconfirmed sign-in never produces a success toast", async()=>{
  const stages=[];
  const host=await desktop({...view(readings),accountSignIn:true},{request:verb=>ok(verb==="POST"?device:{status:"complete"})});
  host.respond((method,input)=>{
    if(method==="accounts")return {ok:true,json:{output:{boot:"a",version:1,provider:"copilot",rows:[]}}};
    stages.push(input.stage);
    return {ok:true,json:{output:input.stage==="begin"?{ok:true,ticket:"example",label:"temporary"}:{ok:false,errorEn:"Account mismatch"}}};
  });
  await add(host);await tick();
  assert.deepEqual(stages,["begin","complete","cancel"]);
  assert.match(host.notices.at(-1)[1],/Account mismatch/);
  assert.match(byKey(host.dialog(),'quota-copilot-error').text,/Account mismatch/);
  assert.ok(byKey(host.dialog(),'quota-copilot-back'));
  assert.doesNotMatch(JSON.stringify(host.notices),/connected|TEST-ONLY/);
});

for(const provider of ['copilot','cursor'])test(`${provider} open picker distinguishes receiving from available native logins`,async()=>{
  const calls=[];
  const row={id:'remote',name:'Named Bot',secondaryLabel:'bot-id',available:false,canRename:true,canEditGMID:true,canPause:true,canRemove:true};
  const host=await desktop({...view(readings),accountSignIn:true});
  host.respond((method,input)=>{calls.push(method);return rpc({boot:'a',provider,version:1,rows:[row]})});
  byKey(host.render(),`quota-${provider}-list`).props.onPress();await tick();
  assert.match(JSON.stringify(host.dialog()),/Receiving sign-in/);
  await byKey(host.dialog(),'quota-account-remote-pick').props.onPress();assert.deepEqual(calls,['accounts']);
  assert.match(host.notices.at(-1)[0],/still being received/);
  host.sendAccounts({boot:'a',provider,version:2,rows:[{...row,name:'Renamed Bot',available:true,canRelogin:true}]});
  assert.match(JSON.stringify(host.dialog()),/Renamed Bot/);assert.doesNotMatch(JSON.stringify(host.dialog()),/Receiving sign-in/);
  host.sendAccounts({boot:'a',provider,version:1,rows:[row]});assert.match(JSON.stringify(host.dialog()),/Renamed Bot/);
  host.sendAccounts({boot:'older',provider,version:9,rows:[row]});assert.match(JSON.stringify(host.dialog()),/Renamed Bot/);
  host.sendAccounts({boot:'a',provider,version:3,rows:[]});assert.equal(byKey(host.dialog(),'quota-account-remote'),undefined);
});

for(const provider of ['copilot','cursor'])test(`${provider} GMID and pause actions work for a receiving account without selecting it`,async()=>{
  const requests=[],menus=[];
  const row={id:'remote',name:'My Bot',secondaryLabel:'old-id',available:false,canRename:true,canEditGMID:true,canPause:true};
  const fixture={choose:spec=>{menus.push(spec.items);return fixture.action},action:'gmid',prompt:()=> ' new-id '};
  const host=await desktop(view(readings),fixture);
  host.respond((method,input)=>{
    if(method==='accounts')return rpc({boot:'a',provider,version:1,rows:[row]});
    assert.equal(method,'edit');requests.push({...input});
    return rpc({ok:true,name:row.name,shared:true,published:false,list:{boot:'a',provider,version:2,rows:[row]}});
  });
  byKey(host.render(),`quota-${provider}-list`).props.onPress();await tick();
  await byKey(host.dialog(),'quota-row-menu-remote').props.onPress();await tick();
  fixture.action='pause';await byKey(host.dialog(),'quota-row-menu-remote').props.onPress();await tick();
  assert.deepEqual(requests,[{provider,id:'remote',action:'gmid',name:'new-id'},{provider,id:'remote',action:'pause',name:undefined}]);
  assert.ok(menus.every(items=>['rename','gmid','pause'].every(id=>items.some(item=>item.id===id))));
  assert.ok(!host.calls.some(([,method])=>method==='select'));assert.deepEqual(host.requests,[]);
});

test('sync status uses only receiver acknowledgments and never treats a launch as delivery',()=>{
  for(const tr of [(zh,en)=>zh,(zh,en)=>en]){
    const saved=signin.scopeNote('cursor',{ok:true,shared:true,published:true,sync:{saved:true,published:true,received:[],pending:['device-b']}},tr);
    const received=signin.scopeNote('cursor',{ok:true,shared:true,published:false,sync:{saved:true,published:false,received:['device-b'],pending:['device-c']}},tr);
    assert.ok(saved.includes('device-b'));assert.ok(!/Confirmed received|已确认接收/.test(saved));
    assert.match(received,/device-b.*device-c/);
  }
});

test('an unconfirmed user never looks like replacement or a device-only fallback',()=>{
  for(const tr of [(zh,en)=>zh,(zh,en)=>en])for(const kept of [true,false]){
    const text=signin.issue({error:'confirmation',result:{ok:false,code:'IDENTITY_UNCONFIRMED',kept}},tr);
    assert.match(text,/原账号未替换|original account was not replaced/);
    assert.equal(/新登录已另行保存|new sign-in was saved separately/.test(text),kept);
    if(!kept)assert.match(text,/尚未确认新登录的保存结果|Saving the new sign-in is unconfirmed/);
    assert.doesNotMatch(text,/仅本机|Local only|only on this device|IDENTITY_UNCONFIRMED/);
  }
});

for(const provider of ['copilot','cursor'])for(const metadata of ['missing','team','changed-team'])
test(`${provider} same-user renewal has no team eligibility branch: ${metadata}`,async()=>{
  const stages=[],wait=Promise.withResolvers();
  const host=await desktop({...view(readings),accountSignIn:true},{choose:()=> 'relogin',
    request:method=>method==='POST'?(provider==='cursor'?newLink(1,now):ok(device)):wait.promise});
  const account={id:'original',name:'My Bot',canRelogin:true,needsSignIn:true,available:true};
  host.respond((method,input)=>{
    if(method==='accounts')return rpc({provider,boot:'a',version:1,rows:[account]});
    assert.equal(method,'signIn');stages.push({...input});
    return rpc(input.stage==='begin'?{ok:true,ticket:'owned',label:'temporary'}:{ok:true,shared:true,published:true});
  });
  byKey(host.render(),`quota-${provider}-list`).props.onPress();await tick();
  const work=byKey(host.dialog(),'quota-row-menu-original').props.onPress();await tick();
  wait.resolve(ok({status:'complete',...(metadata==='missing'?{}:{metadata:{teamID:metadata}})}));
  await work;await tick();
  assert.deepEqual(stages,[{provider,stage:'begin',id:'original'},{provider,stage:'complete',ticket:'owned'}]);
  assert.match(host.notices.at(-1)[1],/sync started/);
  assert.ok(host.requests.every(([method])=>method!=='DELETE'));
  assert.doesNotMatch(JSON.stringify(host.notices),/temporary|owned|team could not|Local only|only on this device/i);
});

for(const provider of ['copilot','cursor'])for(const lang of ['zh-CN','en'])
test(`${provider} shows the actual mismatched user and keeps both logins (${lang})`,async()=>{
  const host=await desktop({...view(readings),accountSignIn:true},{choose:()=> 'relogin',
    request:method=>method==='POST'?(provider==='cursor'?newLink(1,now):ok(device)):ok({status:'complete'})});
  host.setHost(lang);
  const stages=[];
  host.respond((method,input)=>{
    if(method==='accounts')return rpc({provider,boot:'a',version:1,rows:[{id:'original',name:'Bot alias',canRelogin:true}]});
    stages.push(input.stage);
    return rpc(input.stage==='begin'?{ok:true,ticket:'ticket',label:'marker'}:{ok:false,code:'USER_MISMATCH',
      actual:{name:'Different Bot',login:'different-login',email:'different@example.invalid',id:'never-show'},error:'private'});
  });
  byKey(host.render(),`quota-${provider}-list`).props.onPress();await tick();
  await byKey(host.dialog(),'quota-row-menu-original').props.onPress();await tick();
  const text=byKey(host.dialog(),`quota-${provider}-error`).text;
  for(const name of ['Different Bot','different-login','different@example.invalid'])assert.ok(text.includes(name));
  assert.match(text,lang==='en'?/Both sign-ins were kept/:/原账号和新登录均已保留/);
  assert.doesNotMatch(text,/never-show|private/);
  assert.deepEqual(stages,['begin','complete','cancel']);assert.ok(host.requests.every(([method])=>method!=='DELETE'));
});

for (const status of ['saved','launched','unsaved','changed']) test(`Cursor Add shows the verified selection result: ${status}`,async()=>{
  const stages=[];
  const host=await desktop({...view(readings),accountSignIn:true},{request:method=>method==='POST'?newLink(1,now):ok({status:'complete'})});
  host.respond((method,input)=>{
    if(method==='accounts')return rpc({provider:'cursor',boot:'a',version:1,rows:[]});
    stages.push(input.stage);
    if(input.stage==='begin')return rpc({ok:true,ticket:'single',label:'private'});
    const shared=['saved','launched'].includes(status);
    return rpc({ok:true,verifiedAdd:true,preserved:true,local:!shared,shared,published:status==='launched',
      ...(status==='changed'?{scopeNoteEn:'The selection changed. Nothing was shared.'}:{})});
  });
  await add(host,'cursor');await tick();
  assert.match(host.notices.at(-1)[1],{saved:/automatic sync to all/,launched:/sync started/,unsaved:/not confirmed/,changed:/not confirmed/}[status]);
  assert.doesNotMatch(JSON.stringify(host.notices),/loginDeepControl|private|single|unverified|could not be verified/);
  assert.deepEqual(stages,['begin','complete']);assert.equal(host.links.length,1);
});

test('a server requiring a ticket cannot fall back to an unguarded Add', async()=>{
  const host=await desktop({...view(readings),accountSignIn:false});
  byKey(host.cards()[0],'quota-copilot-list').props.onPress();await tick();
  assert.equal(byKey(host.dialog(),'quota-accounts-add'),undefined);
  assert.deepEqual([host.requests,host.links],[[],[]]);
});

test('a completion delivered after its deadline only cancels the ticket',async()=>{
  const stages=[],finish=Promise.withResolvers();
  const fixture={now,request:verb=>verb==='POST'?ok(device):finish.promise};
  const host=await desktop({...view(readings),accountSignIn:true},fixture);
  host.respond((method,input)=>{
    if (method==='accounts') return ok({});
    assert.equal(method,'signIn');stages.push(input.stage);
    return {ok:true,json:{output:{ok:true,ticket:'owned',label:'temporary'}}};
  });
  const run=add(host);await tick();fixture.now+=3600000;
  finish.resolve(ok({status:'complete'}));await run;await tick();
  assert.deepEqual(stages,['begin','cancel']);assert.equal(host.requests.filter(r=>r[0]==='POST').length,1);
  assert.match(JSON.stringify(host.dialog()),/expired/);assert.deepEqual(host.notices,[]);
});

for (const disconnectCount of [0,1]) for (const locale of ['en','zh'])
for (const accepted of [true,false])test(`the ${locale} all-device removal confirms once with ${disconnectCount} native disconnects: ${accepted}`,async()=>{
  const calls=[],fields=[];
  const host=await desktop(view(readings),{choose:({items})=>{assert.ok(items.some(i=>i.id==='remove'));return 'remove'},
    confirm:spec=>{fields.push(spec);return accepted}});
  host.setHost(locale);
  const list={boot:'a',provider:'cursor',version:1,rows:[{id:'opaque',name:'Original',canRemove:true,active:false}]};
  host.respond((method,input)=>{
    if(method==='accounts')return {ok:true,json:{output:list}};
    assert.equal(method,'remove');calls.push(input);
    const output=input.stage==='prepare'?{ok:true,ticket:'example',summary:{provider:'cursor',name:'Original',scope:'shared',linkedCount:disconnectCount?3:0,disconnectCount,
      effect:'仅断开本机这条连接。同步后各设备将从列表隐藏此账号，停止选号、轮换和续期。保留其他设备登录和历史连接。'}}:{ok:true};
    return {ok:true,json:{output}};
  });
  byKey(host.cards()[1],'quota-cursor-list').props.onPress();await tick();
  await byKey(host.dialog(),'quota-account-opaque').props.onContextMenu({x:0,y:0});await tick();
  assert.equal(fields.length,1);assert.equal(fields[0].destructive,true);assert.match(fields[0].title,/Original/);
  const text=fields[0].body;
   assert.match(text,locale==='zh'?/所有自动同步电脑.*登录信息.*离线电脑/:/every automatically synced device.*Offline devices/);
   assert.doesNotMatch(text,/stay signed in|Other devices are unchanged|仅断开本机|历史登录/);
  assert.deepEqual(calls.map(x=>x.stage),['prepare',accepted?'confirm':'cancel']);
  assert.equal(calls[0].scope,'shared');assert.equal(calls[1].ticket,'example');
  assert.equal(calls[1].confirmed,accepted?true:undefined);assert.equal(host.notices.length,accepted?1:0);
});

for (const state of ['BUSY','PENDING','MISMATCH','ACTIVE']) test(`remove handles ${state} without preparing a second request`,async()=>{
  const requests=[],confirmations=[];
  const host=await desktop(view(readings),{choose:({items})=>items.some(i=>i.id==='remove')?'remove':'local',
    confirm:spec=>{confirmations.push(spec);return true}});
  const list={boot:'a',provider:'cursor',version:1,rows:[{id:'view-1',name:'Same',canRemove:true,removeBlock:state==='ACTIVE'?'ACTIVE':''}]};
  host.respond((method,input)=>{
    if(method==='accounts')return {ok:true,json:{output:list}};
    assert.equal(method,'remove');requests.push(input);
    const summary={provider:'cursor',name:state==='MISMATCH'?'Different':'Same',scope:'shared',linkedCount:1,disconnectCount:1};
    const output=input.stage==='prepare'?{ok:true,ticket:'one',summary}:requests.length===2?{ok:false,code:state}:{ok:true};
    return {ok:true,json:{output}};
  });
  byKey(host.cards()[1],'quota-cursor-list').props.onPress();await tick();
  await byKey(host.dialog(),'quota-account-view-1').props.onContextMenu({x:0,y:0});await tick();
  if (state==='ACTIVE'||state==='MISMATCH') {
    assert.equal(confirmations.length,0);assert.deepEqual(requests.map(r=>r.stage),state==='ACTIVE'?[]:['prepare','cancel']);
  } else {
    assert.deepEqual(requests.map(r=>r.stage),['prepare','confirm','confirm']);
    assert.deepEqual(requests.slice(1).map(r=>r.ticket),['one','one']);
    assert.match(confirmations[0].body,/every automatically synced device/);assert.match(confirmations[1].body,state==='PENDING'?/finish saving/:/busy/);
  }
});

test('malformed counts or a mismatched label cancel the preview before any confirmation',async()=>{
  const invalid=[undefined,null,0,-1,1.1,NaN,Infinity,2**53,'3',true].map(linkedCount=>({linkedCount}));
  for (const change of [...invalid,{disconnectCount:null},{disconnectCount:2},{secondaryLabel:'Other'},{secondaryLabel:11}]) {
    const calls=[];let dialogs=0;
    const host=await desktop(view(readings),{choose:({items})=>items.some(i=>i.id==='remove')?'remove':'local',confirm:()=>{dialogs++;return true}});
    const list={boot:'a',provider:'cursor',version:1,rows:[{id:'handle',name:'Example',secondaryLabel:'First',canRemove:true}]};
    host.respond((method,input)=>{
      if(method==='accounts')return {ok:true,json:{output:list}};
      calls.push(input.stage);
      return {ok:true,json:{output:{ok:true,ticket:'test',summary:{provider:'cursor',name:'Example',scope:'shared',linkedCount:3,disconnectCount:1,...change}}}};
    });
    byKey(host.cards()[1],'quota-cursor-list').props.onPress();await tick();
    await byKey(host.dialog(),'quota-account-handle').props.onContextMenu({x:0,y:0});await tick();
    assert.equal(dialogs,0);assert.deepEqual(calls,['prepare','cancel']);
  }
});

for (const language of ['zh','en'])test(`an indistinguishable ${language} account refuses removal without showing a second choice`,async()=>{
  const calls=[];let prompts=0;
  const host=await desktop(view(readings),{choose:()=>{prompts++;return 'remove'},confirm:assert.fail});
  host.setHost(language);
  host.respond((method,input)=>{
    calls.push(method);
    const rows=['alpha','beta'].map(id=>({id,name:'Account',secondaryLabel:'Same',canRemove:true,canRename:true,removeBlock:'DUPLICATE_LABEL'}));
    return {ok:true,json:{output:{boot:'a',provider:'cursor',version:1,rows}}};
  });
  byKey(host.cards()[1],'quota-cursor-list').props.onPress();await tick();
  await byKey(host.dialog(),'quota-account-alpha').props.onContextMenu({x:0,y:0});await tick();
  assert.equal(prompts,1);assert.deepEqual(calls,['accounts']);
  assert.match(host.notices.at(-1)[0],language==='zh'?/多个账号.*不同的名称/:/accounts.*distinct names/);
});

for (const provider of ['copilot','cursor','openai'])test(`${provider}: the dots and secondary click share a native menu and cannot select a row`,async()=>{
  const menus=[];
  const row={id:'sample',name:'Indigo',secondaryLabel:'Demo',canRename:true,canRelogin:true,canRemove:true,editable:provider==='copilot'};
  const list={boot:'a',provider,version:1,rows:[row,{...row,id:'active',name:'Other',active:true}]};
  const host=await desktop({...view(readings),accountSignIn:true},{choose:options=>{menus.push(options)}});
  host.respond(method=>{assert.equal(method,'accounts');return {ok:true,json:{output:list}}});
  byKey(host.render(),`quota-${provider}-list`).props.onPress();await tick();
  const dialog=host.dialog();
  const dots=byKey(dialog,'quota-row-menu-sample'), body=byKey(dialog,'quota-account-sample');
  assert.match(nodes(dialog).find(n=>n.kind==='dialogHeader').props.description,/Highest remaining percentage first/);
  const ids=()=>nodes(host.dialog()).filter(n=>n.props.key?.endsWith('-pick')).map(n=>n.props.key);
  assert.deepEqual(ids(),['quota-account-sample-pick','quota-account-active-pick']);
  host.sendAccounts({...list,version:2,rows:list.rows.toReversed()});
  assert.deepEqual(ids(),['quota-account-active-pick','quota-account-sample-pick']);
  host.language('zh');assert.match(JSON.stringify(host.dialog()),/按剩余额度百分比从高到低排列/);host.language('en');
  assert.equal(nodes(dialog).filter(n=>n.props.icon==='outline-dots').length,2);
  assert.equal(dots.props.label,'More actions');assert.equal(dots.props.size,'small');
  await dots.props.onPress();await body.props.onContextMenu({x:275,y:90});await tick();
  assert.equal(menus.length,2);assert.equal(menus[0].anchorKey,dots.props.key);assert.equal(menus[0].align,'end');
  assert.deepEqual([menus[1].x,menus[1].y],[275,90]);assert.deepEqual(menus[0].items,menus[1].items);
  const actions=Array.from(menus[0].items,x=>x.id).filter(Boolean);
  assert.deepEqual(actions,provider==='copilot'?['relogin','rename','pause','remove']:['relogin','rename','remove']);
  assert.deepEqual(host.calls.map(([,method])=>method),['view','accounts']);assert.ok(host.dialog());
});

for (const reducedMotion of [false, true]) test(`native account layout, color and identity across refresh (reduced=${reducedMotion})`, async () => {
  const host = await desktop(view(readings), {reducedMotion});
  const a = {id:"a", name:"Alpha", state:"ready", percent:81, percentText:"81%", tone:"normal"};
  const b = {id:"b", name:"Beta", state:"ready", percent:15, percentText:"15%", tone:"danger"};
  const list = {boot:"a", provider:"copilot", version:1, rows:[a,b]};
  host.respond(() => ({ok:true,json:{output:list}}));
  byKey(host.render(),"quota-copilot-list").props.onPress(); await tick();
  const updates = host.panelUpdates();
  const keys = () => Array.from(byKey(host.dialog(),"quota-rows-copilot").children, r => r.props.key);
  const before = byKey(host.dialog(),"quota-account-a");
  host.sendAccounts({...list,version:2,loading:true,cachedSince:now-60000,total:2,
    rows:list.rows.map(r=>({...r,state:"loading",cached:true}))});
  const during = byKey(host.dialog(),"quota-account-a");
  assert.equal(JSON.stringify(during),JSON.stringify(before));
  assert.equal(nodes(during).find(n=>n.text==="81%").props.color,"status-success");
  assert.ok(nodes(during).some(n=>n.props.fill==="status-success"));
  assert.match(JSON.stringify(host.dialog()),/Checking 0\/2.*cached/);
  assert.equal(!!during.props.layout,!reducedMotion);
  if (!reducedMotion) {
    assert.match(during.props.enter,/fade slide-up spring:/);
    assert.match(during.props.exit,/fade scale spring:/);
  } else assert.equal(during.props.enter ?? during.props.exit, undefined);
  host.sendAccounts({...list,version:3,rows:[b,{...a,percent:4,percentText:"4%",tone:"danger"}]});
  assert.deepEqual(keys(),["quota-account-b","quota-account-a"]);
  host.sendAccounts({...list,version:4,rows:[b]});
  assert.deepEqual(keys(),["quota-account-b"]);
  host.sendAccounts({...list,version:5,rows:[a,b]});
  assert.deepEqual(keys(),["quota-account-a","quota-account-b"]);
  assert.equal(host.panelUpdates(),updates);
  host.dispose();
});

test("right-click renames the selected row, including a fresh local login, without triggering selection", async () => {
  for (const provider of ["copilot", "cursor", "openai"]) {
    const edits = [], menus = [];
    const fixture = {
      choose: ({ items }) => { menus.push(Array.from(items, i => i.id).filter(Boolean)); return "rename"; },
      prompt: ({ initial }) => { assert.equal(initial, "Example"); return " New name "; },
    };
    const host = await desktop(view(readings), fixture);
    const rows = [
      { id: "local", name: "Example", active: true, local: true, state: "error", editable: false, canRename: true },
      { id: "other", name: "Example", state: "loading", editable: false, canRename: true },
    ];
    if (provider === "copilot") rows.push({ id: "paused", name: "Example", paused: true, state: "paused", editable: true });
    host.respond((method, input) => {
      if (method === "accounts") return { ok: true, json: { output: { provider, boot: "a", version: 1, rows } } };
      edits.push(structuredClone(input));
      return { ok: true, json: { output: { ok: true, name: input.name } } };
    });
    byKey(host.render(), `quota-${provider}-list`).props.onPress();
    await tick();
    for (const r of rows) {
      await byKey(host.dialog(), "quota-account-" + r.id).props.onContextMenu({ x: 2, y: 3 });
      await tick();
      assert.deepEqual(menus.at(-1), r.paused ? ["rename", "resume"] : ["rename"]);
    }
    assert.deepEqual(edits, rows.map(r => ({ provider, id: r.id, action: "rename", name: "New name" })));
    assert.ok(!host.calls.some(([, method]) => method === "select"));
    assert.deepEqual(host.requests, []);
  }
});

test("saving a name keeps every row and balance on screen, a refused name goes back", async () => {
  let saved, stored = "Example", version = 1;
  const host = await desktop(view(readings), { choose: () => "rename", prompt: () => "New name" });
  const list = () => ({ provider: "copilot", boot: "a", version: version++, rows: [
    { id: "one", name: stored, percentText: "72.00%", state: "ready", canRename: true },
    { id: "two", name: "Other", percentText: "40.00%", state: "ready", canRename: true },
  ] });
  host.respond(method => method === "edit" ? saved.promise : { ok: true, json: { output: list() } });
  const body = () => JSON.stringify(host.dialog());
  byKey(host.render(), "quota-copilot-list").props.onPress();
  await tick();
  for (const ok of [false, true]) {
    saved = Promise.withResolvers();
    const editing = byKey(host.dialog(), "quota-account-one").props.onContextMenu({ x: 1, y: 1 });
    await tick();
    for (const text of ["New name", "72.00%", "Other", "40.00%", "Saving"]) assert.ok(body().includes(text), text);
    if (ok) stored = "New name";
    saved.resolve({ ok: true, json: { output: ok ? { ok, name: stored, list: list() } : { ok, error: "refused" } } });
    await editing;
    assert.doesNotMatch(body(), /Saving/);
    for (const text of [stored, "72.00%", "Other", "40.00%"]) assert.ok(body().includes(text), text);
    assert.equal(body().includes("New name"), ok);
  }
  // Only the refused change needs the list again.
  assert.deepEqual(host.calls.map(c => c[1]), ["view", "accounts", "edit", "accounts", "edit"]);
});

test("Desktop adds Copilot through the native GitHub.com flow, then reuses the account list", async () => {
  const gate = Promise.withResolvers();
  const states = ["pending", "complete"];
  const fixture = { request: method => ok(method === "POST" ? device : { status: states.shift() }), wait: () => gate.promise };
  const host = await desktop({ ...view(readings), locationScoped: true }, fixture);
  host.respond((method, input, { directory }) => method === "view"
    ? { ok: true, json: { ...view(readings, 1, "new"), locationScoped: true } }
    : ({ ok: true, json: { output: { boot: directory === "another" ? "new" : "a", version: 2, provider: input.provider,
    rows: [{ id: "fixture", name: "New account", active: true, state: "ready" }] } } }));
  const [copilot, cursor, openai] = host.cards();
  assert.equal(copilot.props.onPress, undefined);
  assert.equal(byKey(copilot, "quota-copilot-add"), undefined);
  assert.equal(byKey(cursor, "quota-cursor-add"), undefined);
  assert.ok(!nodes(openai).some(n => n.kind === "iconButton"));
  const signingIn = add(host);
  await add(host);
  await tick();
  assert.deepEqual(host.calls, [["quota", "view"],["quota", "accounts"]]);
  assert.deepEqual(host.links, [device.url]);
  assert.deepEqual(host.copies, []);
  assert.match(JSON.stringify(host.dialog()), /TEST-ONLY/);
  assert.doesNotMatch(JSON.stringify(host.render()), /TEST-ONLY/);
  host.language("zh");
  const dialog = host.dialog();
  assert.match(JSON.stringify(dialog), /复制验证码/);
  byKey(dialog, "quota-copilot-copy").props.onPress();
  byKey(dialog, "quota-copilot-browser").props.onPress();
  assert.deepEqual(host.copies, ["TEST-ONLY"]);
  assert.deepEqual(host.links, [device.url, device.url]);
  fixture.directory = "another";
  host.navigate();
  await tick();
  assert.match(JSON.stringify(host.dialog()), /TEST-ONLY/);
  gate.resolve();
  await signingIn;
  await tick();
  const scope = { server: "local", directory: "fixture", timeout: 30 };
  assert.deepEqual(host.requests, [
    ["POST", oauth, { methodID: "device", answer: { deploymentType: "github.com" } }, scope],
    ["GET", `${oauth}/con_fixture`, undefined, scope], ["GET", `${oauth}/con_fixture`, undefined, scope],
  ]);
  assert.deepEqual(host.calls.map(c => c[1]), ["view", "accounts", "view", "accounts"]);
  assert.equal(host.targets.at(-1).directory, "another");
  assert.match(JSON.stringify(host.dialog()), /New account/);
  assert.doesNotMatch(JSON.stringify([host.notices, host.dialog()]), /TEST-ONLY/);
});

const period = device.time.expires - device.time.created;
const newCode = (index, created) => ok({ ...device, attemptID: `con_${index}`, instructions: `Enter code: TEST-000${index}`,
  time: { created, expires: created + period } });
const missingAttempt = { ok: false, status: 404, json: { _tag: "IntegrationAttemptNotFoundError" } };

test("one dialog waits for five native periods, retires old codes and only opens the browser once", async () => {
  let starts = 0, pending;
  const fixture = { now, wait: () => (pending = Promise.withResolvers()).promise, request(method) {
    if (method === "POST") return newCode(++starts, fixture.now);
    if (method === "DELETE") return ok(null);
    if (fixture.now === now + starts * period) {
      if (starts === 1) return ok({ status: "expired" });
      if (starts === 2) return ok({ status: "failed", message: "Device authorization failed: expired_token" });
    }
    return ok({ status: "pending" });
  } };
  const host = await desktop(view(readings), fixture);
  host.language("zh");
  const work = add(host);
  for (let i = 1; i <= 5; i++) {
    await tick();
    assert.equal(starts, i);
    const body = host.dialog();
    const text = byKey(body, "quota-copilot-time").text;
    assert.match(text, i === 5 ? /10 分钟后结束/ : new RegExp(`${60 - 10 * i} 分钟。`));
    assert.equal(text.includes("验证码已更新"), i > 1);
    assert.match(JSON.stringify(body), new RegExp(`TEST-000${i}`));
    if (i > 1) assert.doesNotMatch(JSON.stringify(body), new RegExp(`TEST-000${i - 1}`));
    const copy = byKey(body, "quota-copilot-copy").props.onPress;
    if (i === 2) copy();
    fixture.now += period;
    copy(); // The displayed code just expired, before the next poll.
    pending.resolve();
  }
  await work;
  await tick();
  assert.equal(starts, 5);
  assert.deepEqual(host.links, [device.url]);
  assert.deepEqual(host.copies, ["TEST-0002"]);
  assert.deepEqual(host.requests.filter(r => r[0] === "DELETE").map(r => r[1]), [3, 4, 5].map(i => `${oauth}/con_${i}`));
  assert.match(JSON.stringify(host.dialog()), /本次授权已过期/);
  assert.doesNotMatch(JSON.stringify([host.dialog(), host.notices]), /TEST-/);
});

const cursorOauth = "/api/integration/cursor/connect/oauth";
const cursorPage = index => `https://cursor.com/loginDeepControl?challenge=TEST-${index}&uuid=fixture-${index}&mode=login&redirectTarget=cli`;
const newLink = (index, created) => ok({ attemptID: `con_${index}`, mode: "auto", instructions: "Complete login in the browser",
  url: cursorPage(index), time: { created, expires: created + period } });

for(const scenario of ['same','cancel','host-expired','other-attempt','grace-over'])test(`Cursor at the five-minute boundary: ${scenario}`,async()=>{
  const stages=[],calls=[];let pending;
  const fixture={now,wait:()=> (pending=Promise.withResolvers()).promise,request(verb,route){
    calls.push(verb);
    if(verb==='POST')return newLink(1,now);
    if(verb==='DELETE')return ok(null);
    assert.equal(route,`${cursorOauth}/con_1`);
    const complete=fixture.now>now+300000;
    return ok({status:complete?'complete':'pending',time:{created:now+Number(complete&&scenario==='other-attempt'),expires:now+period}});
  }};
  const host=await desktop({...view(readings),accountSignIn:true},fixture);
  host.respond((method,input)=>{
    if(method==='accounts')return {ok:true,json:{output:{boot:'a',version:1,provider:'cursor',rows:[]}}};
    assert.equal(method,'signIn');stages.push(input.stage);
    if(input.stage!=='begin')assert.equal(input.ticket,'checked');
    return {ok:true,json:{output:input.stage==='begin'?{ok:true,ticket:'checked',label:'temporary'}:{ok:true}}};
  });
  const work=add(host,'cursor');await tick();
  fixture.now=now+59_000;pending.resolve();await tick();
  assert.match(byKey(host.dialog(),'quota-cursor-progress').text,/59s/);
  fixture.now=now+300_000;pending.resolve();await tick();
  assert.match(JSON.stringify(host.dialog()),/final result/);assert.equal(byKey(host.dialog(),'quota-cursor-browser'),undefined);
  assert.equal(calls.includes('DELETE'),false);assert.deepEqual(host.links,[cursorPage(1)]);
  if(scenario==='cancel')host.dismiss();
  fixture.now=now+(scenario==='host-expired'?period:scenario==='grace-over'?316_000:303_000);
  pending.resolve();await work;await tick();
  assert.deepEqual(stages,['begin',scenario==='same'?'complete':'cancel']);
  assert.equal(calls.filter(r=>r==='POST').length,1);
  assert.doesNotMatch(JSON.stringify(host.notices),/temporary|checked|challenge|TEST-/);
});

test('a verification failure stays in the original dialog until the user returns to accounts',async()=>{
  const stages=[];
  const host=await desktop({...view(readings),accountSignIn:true},{request:verb=>verb==='POST'?newLink(1,now):ok({status:'complete'})});
  host.respond((method,input)=>{
    if(method==='accounts')return {ok:true,json:{output:{boot:'a',version:3,provider:'cursor',rows:[]}}};
    stages.push(input.stage);
    const output=input.stage==='begin'?{ok:true,ticket:'sample',label:'temporary'}:{ok:false,code:'BUSY',error:'internal',errorEn:'internal'};
    return {ok:true,json:{output}};
  });
  await add(host,'cursor');await tick();
  assert.match(byKey(host.dialog(),'quota-cursor-error').text,/sign-in.*sync.*in progress/);
  host.setHost('zh-CN');assert.match(byKey(host.dialog(),'quota-cursor-error').text,/账号正在同步/);
  assert.doesNotMatch(JSON.stringify([host.dialog(),host.notices]),/internal|challenge|temporary/);
  await byKey(host.dialog(),'quota-cursor-back').props.onPress();await tick();
  assert.ok(byKey(host.dialog(),'quota-accounts-add'));assert.deepEqual(stages,['begin','complete','cancel']);
});

test('sign-in status messages distinguish verification failures without exposing server internals',()=>{
  const codes=['IDENTITY','USER_MISMATCH','STALE','CANCELLED','NO_CALLBACK','BUSY'];
  for (const tr of [(zh,en)=>zh,(zh,en)=>en]){
    const all=codes.map(code=>signin.issue({error:'confirmation',result:{code}},tr,'private provider detail'));
    assert.equal(new Set(all).size,codes.length);assert.doesNotMatch(all.join(' '),/private provider detail/);
  }
});

test("Cursor shares the flow with a private link, its shorter wait and the host's card title", async () => {
  let starts = 0, pending;
  const wait = 300_000;
  const fixture = { now, wait: () => (pending = Promise.withResolvers()).promise, request(method) {
    if (method === "POST") {
      const next=newLink(++starts, fixture.now);
      next.json.data.time.expires=fixture.now+wait;
      return next;
    }
    if (method === "DELETE") return ok(null);
    if (starts === 2 && fixture.now === now + 2 * wait) return ok({ status: "failed", message: "Poll timed out" });
    return ok({ status: starts === 3 && fixture.now > now + 2 * wait ? "complete" : "pending" });
  } };
  const host = await desktop(view(readings), fixture);
  host.respond((method, input) => ({ ok: true, json: { output: { boot: "a", version: 2, provider: input.provider,
    rows: [{ id: "fixture", name: "New account", active: true, state: "ready" }] } } }));
  const named = structuredClone(view(readings, 2));
  named.providers[1].title = "Grok Build";
  host.send(named);
  assert.equal(byKey(host.render(), "quota-cursor-add"),undefined);
  const work = add(host, "cursor");
  for (let i = 1; i <= 3; i++) {
    await tick();
    assert.equal(starts, i);
    const body = host.dialog();
    assert.match(JSON.stringify(body), /Add Grok Build account/);
    assert.match(byKey(body, "quota-cursor-time").text, new RegExp(`New link in ~5 min · up to ${30 - 5 * i} min left`));
    assert.equal(byKey(body, "quota-cursor-time").text.includes("reopen it"), i > 1);
    assert.doesNotMatch(JSON.stringify([body, host.render(), host.notices]), /TEST-/);
    for (const key of ["copilot", "cursor"]) assert.equal(byKey(host.render(), `quota-${key}-add`), undefined);
    // A replaced link opens on request only.
    assert.deepEqual(host.links, [1, 2].slice(0, Math.max(1, i - 1)).map(cursorPage));
    if (i === 2) {
      byKey(body, "quota-cursor-copy").props.onPress();
      byKey(body, "quota-cursor-browser").props.onPress();
    }
    fixture.now += i < 3 ? wait : 1000;
    pending.resolve();
  }
  await work;
  await tick();
  assert.deepEqual(host.copies, [cursorPage(2)]);
  assert.deepEqual(host.requests.filter(r => r[0] !== "GET").map(r => r.slice(0, 3)), [
    ["POST", cursorOauth, { methodID: "oauth" }], ["DELETE", `${cursorOauth}/con_1`, undefined],
    ["POST", cursorOauth, { methodID: "oauth" }], ["POST", cursorOauth, { methodID: "oauth" }],
  ]);
  assert.match(JSON.stringify(host.dialog()), /New account/);
  assert.deepEqual(host.notices.at(-1), ["Grok Build connected"]);
  assert.deepEqual(host.calls.map(c => c[1]), ["view", "accounts", "accounts"]);
});

test("a transient 404 after a quota reload keeps the original attempt and accepts its completion", async () => {
  const gate = Promise.withResolvers();
  const replies = [missingAttempt, ok({ status: "complete" })];
  const host = await desktop(view(readings), { wait: () => gate.promise,
    request: method => method === "POST" ? ok(device) : replies.shift() });
  const work = add(host);
  await tick();
  const replacement = view(readings, 1, "reloaded");
  host.respond(method => rpc(method === "view" ? replacement : { boot: "reloaded", provider: "copilot", version: 1, rows: [] }));
  host.send(replacement);
  await tick();
  assert.match(JSON.stringify(host.dialog()), /TEST-ONLY/);
  gate.resolve();
  await work;
  assert.deepEqual(host.requests.map(r => r[0]), ["POST", "GET", "GET"]);
  assert.deepEqual(host.links, [device.url]);
  assert.deepEqual(host.notices, [["GitHub Copilot connected"]]);
});

test("a lost attempt gets one replacement inside the original deadline, repeated 404s are not expiry", async () => {
  let starts = 0;
  const fixture = { now, wait: async () => { fixture.now += 1000; },
    request: method => method === "POST" ? newCode(++starts, fixture.now) : missingAttempt };
  const host = await desktop(view(readings), fixture);
  await add(host);
  assert.equal(starts, 2);
  assert.deepEqual(host.requests.map(r => r[0]), ["POST", "GET", "GET", "GET", "POST", "GET", "GET", "GET"]);
  assert.deepEqual(host.links, [device.url]);
  assert.match(JSON.stringify(host.dialog()), /lost track/);
  assert.doesNotMatch(JSON.stringify(host.dialog()), /expired|TEST-/);
});

test("closing during renewal cancels the late replacement; waking after the deadline never requests one", async () => {
  for (const asleep of [false, true]) {
    const delayed = Promise.withResolvers();
    let starts = 0;
    const fixture = { now, request(method) {
      if (method === "POST") return ++starts === 1 ? ok(device) : delayed.promise;
      fixture.now = now + (asleep ? 6 : 1) * period;
      return ok({ status: "expired" });
    } };
    const host = await desktop(view(readings), fixture);
    const work = add(host);
    await tick();
    if (asleep) assert.match(JSON.stringify(host.dialog()), /expired/);
    else { host.dismiss(); delayed.resolve(newCode(2, fixture.now)); }
    await work;
    assert.deepEqual(host.requests.map(r => r[0]), asleep ? ["POST", "GET"] : ["POST", "GET", "POST", "DELETE"]);
    assert.deepEqual(host.links, [device.url]);
    assert.deepEqual(host.notices, []);
  }
});

test("normal card clicks still show accounts, both pickers offer add, and denial can be retried", async () => {
  const failure = { status: "failed", message: "This GitHub account is not signed up for GitHub Copilot. private detail" };
  const fixture = { request: method => ok(method === "POST" ? device : failure) };
  const host = await desktop(view(readings), fixture);
  host.respond((method, input) => ({ ok: true, json: { output: { boot: "a", version: 1, provider: input.provider, rows: [] } } }));
  byKey(host.cards()[1], "quota-cursor-list").props.onPress();
  await tick();
  assert.ok(byKey(host.dialog(), "quota-accounts-add"));
  host.dismiss();
  byKey(host.cards()[0], "quota-copilot-list").props.onPress();
  await tick();
  assert.deepEqual(host.requests, []);
  await byKey(host.dialog(), "quota-accounts-add").props.onPress();
  assert.match(JSON.stringify(host.dialog()), /needs GitHub Copilot access/);
  assert.doesNotMatch(JSON.stringify(host.dialog()), /TEST-ONLY|private detail/);
  assert.deepEqual(host.requests.map(r => r[0]), ["POST", "GET"]);
  fixture.request = method => ok(method === "POST" ? { ...device, attemptID: "con_new" } : { status: "failed", message: "access_denied" });
  await byKey(host.dialog(), "quota-copilot-retry").props.onPress();
  assert.match(JSON.stringify(host.dialog()), /authorization failed/);
  assert.deepEqual(host.requests.map(r => r[0]), ["POST", "GET", "POST", "GET"]);
  assert.equal(host.requests.at(-1)[1], `${oauth}/con_new`);
  assert.deepEqual(host.calls.map(c => c[1]), ["view", "accounts", "accounts"]);
});

test("dismissal, disposal and a service restart cancel only the originating attempt and ignore late replies", async () => {
  for (const close of ["dismiss", "dispose", "restart"]) {
    const delayed = Promise.withResolvers();
    const lateStart = close === "dismiss";
    const fixture = { request: method => method === "DELETE" ? ok(null) : method === "POST" && !lateStart ? ok(device) : delayed.promise };
    const host = await desktop(view(readings), fixture);
    const signingIn = add(host);
    await tick();
    if (close === "restart") {
      host.respond(() => rpc(view(readings, 1, "b")));
      host.send(view(readings, 1, "b"));
      await tick();
    }
    else host[close]();
    fixture.server = "other";
    delayed.resolve(ok(lateStart ? device : { status: "complete" }));
    await signingIn;
    await tick();
    assert.deepEqual(host.links, lateStart ? [] : [device.url]);
    assert.deepEqual(host.requests.filter(([verb]) => verb === "DELETE").map(x => [x[1], x[3].server]), [[`${oauth}/con_fixture`, "local"]]);
    assert.deepEqual(host.calls.map(c => c[1]), close === "restart" ? ["view", "accounts", "view"] : ["view", "accounts"]);
    assert.deepEqual(host.notices, []);
  }
});

test("no login on a read-only server or external navigation on invalid native responses", async () => {
  const readOnly = await desktop(view(readings), { readOnly: true });
  await add(readOnly);
  assert.deepEqual(readOnly.requests, []);
  for (const invalid of [{ url: "https://github.com.example.invalid/login/device" }, { mode: "code" },
    { instructions: "bad" }, { attemptID: "../unrelated" }, { time: { expires: now - 1 } }]) {
    const host = await desktop(view(readings), { request: () => ok({ ...device, ...invalid }) });
    await add(host);
    await tick();
    assert.deepEqual(host.links, []);
    assert.ok(byKey(host.dialog(), "quota-copilot-retry"));
    assert.deepEqual(host.requests.map(r => r[0]), invalid.attemptID ? ["POST"] : ["POST", "DELETE"]);
  }
  for (const url of [device.url, "https://cursor.com.example.invalid/loginDeepControl?uuid=x", "http://cursor.com/loginDeepControl?uuid=x",
    "https://cursor.com/other?uuid=x", "https://cursor.com/loginDeepControl?uuid=x#@example.invalid"]) {
    const host = await desktop(view(readings), { request: () => ok({ ...newLink(1, now).json.data, url }) });
    await add(host, "cursor");
    assert.deepEqual(host.links, []);
    assert.ok(byKey(host.dialog(), "quota-cursor-retry"));
  }
});

for (const [i, key] of ["copilot", "cursor", "openai"].entries()) {
  test(`Desktop keeps other cards in place during a native ${key} switch`, async () => {
    const host = await desktop();
    const before = host.cards();
    const pending = view({ ...readings, [key]: { switching: true, slots: readings[key].windows?.length || 1 } }, 2, "a", true);
    host.send({ data: pending });
    const during = host.cards();
    assert.equal(before.length, 3);
    assert.deepEqual(during.map(c => c.props.key), before.map(c => c.props.key));
    assert.deepEqual(during.map(height), before.map(height));
    for (let j = 0; j < before.length; j++) {
      if (j !== i) assert.equal(JSON.stringify(during[j]), JSON.stringify(before[j]));
    }
    assert.match(JSON.stringify(during[i]), /Loading/);
    assert.doesNotMatch(JSON.stringify(during[i]), /%|AI credits|\$/);
    assert(!summaryText(pending).includes(readings[key].percentText));
    host.send(view(readings, 1));
    assert.match(JSON.stringify(host.cards()[i]), /Loading/);
    host.send(view(readings, 3));
    assert.equal(JSON.stringify(host.cards()), JSON.stringify(before));
  });
}

test("Desktop keeps the collapsed setting and shows a stale service warning until recovery", async () => {
  const host = await desktop();
  const [toggle, refresh] = host.render().children[0].children;
  toggle.props.onPress();
  assert.equal(host.cards().length, 0);
  host.respond(() => ({ ok: false }));
  await refresh.props.onPress();
  assert.match(JSON.stringify(host.render()), /Offline/);
  host.send(view(readings, 2));
  assert.equal(host.cards().length, 0);
  host.render().children[0].children[0].props.onPress();
  assert.equal(host.cards().length, 3);
  assert.deepEqual(host.calls, [["quota", "view"], ["quota", "refresh"]]);
});

test("a disconnected client hides only the expired amount without a quota request", async () => {
  const timers = [];
  const fake = {now, delay:(s,fn)=>timers.push({s,fn})};
  const packet = t => view({...readings,cursor:{...readings.cursor,validUntil:t,validFrom:now-1000,percentText:"$57.00"}});
  const host = await desktop(packet(now+3000),fake);
  host.send(packet(now+6000));
  assert.match(JSON.stringify(host.render()),/\$57\.00/);
  assert.equal(timers.filter(t=>t.s===3).length,1);
  fake.now+=3000; timers.find(t=>t.s===3).fn();
  assert.match(JSON.stringify(host.render()),/\$57\.00/);
  fake.now+=3000; timers.at(-1).fn();
  assert.doesNotMatch(JSON.stringify(host.render()),/\$57\.00/);
  assert.match(JSON.stringify(host.render()),/Balance unavailable/);
  assert.match(JSON.stringify(host.render()),/81\.00%/);
  assert.equal(host.calls.length,1);
});

for (const locationScoped of [true, false]) {
  test(`Desktop waits for the current reader before showing early cards and rows (scoped: ${locationScoped})`, async () => {
    const first = Promise.withResolvers();
    const host = await desktop(null, { directory: "/a", reply: () => first.promise });
    const origin = { directory: locationScoped ? "/a" : "/shared" };
    const packet = (boot, seq, data) => ({ ...view(data, seq, boot), locationScoped });
    const rows = (boot, version, name) => ({ boot, provider: "copilot", version, locationScoped, rows: [{ id: "1", name }] });
    const current = { ...readings, openai: disconnected };
    host.sendAccounts(rows("old", 800, "Retired"), origin);
    host.send(packet("new", 7, current), origin);
    host.sendAccounts(rows("new", 4, "Current"), origin);
    host.send(packet("new", 2, readings), origin);
    host.sendAccounts(rows("new", 1, "Earlier"), origin);
    host.send(packet("old", 900, readings), origin);
    host.sendAccounts(rows("old", 901, "Retired"), origin);
    await tick();
    assert.equal(host.cards().length, 0);
    first.resolve(rpc(packet("new", 1, readings)));
    await tick();
    assert.deepEqual(host.cards().map(card => card.props.key), ["quota-card-copilot", "quota-card-cursor"]);
    assert.equal(host.calls.length, 1);
    host.respond(() => rpc(rows("new", 2, "Earlier")));
    byKey(host.render(), "quota-copilot-list").props.onPress();
    await tick();
    assert.match(JSON.stringify(host.dialog()), /Current/);
    assert.doesNotMatch(JSON.stringify(host.dialog()), /Earlier|Retired/);
    host.dispose();
  });
}

test("Desktop confirms a replacement during a live update and ignores an older reconnect", async () => {
  const host = await desktop();
  const reconnect = Promise.withResolvers(), current = Promise.withResolvers();
  host.respond(() => reconnect.promise);
  host.reconnect();
  await tick();
  host.respond(() => current.promise);
  const changed = view({ ...readings, openai: disconnected }, 5, "b");
  host.send(changed);
  host.send(changed);
  await tick();
  assert.equal(host.cards().length, 3);
  host.send(view(readings, 23, "a"));
  current.resolve(rpc(view(readings, 1, "b")));
  await tick();
  reconnect.resolve(rpc(view(readings, 24, "a")));
  await tick();
  assert.equal(host.calls.length, 3);
  assert.equal(host.cards().length, 2);
  host.dispose();
});

test("Desktop can recover a failed first read from a push without trusting its origin", async () => {
  const host = await desktop(null, { reply: () => ({ ok: false }) });
  assert.match(JSON.stringify(host.render()), /Offline/);
  host.respond(() => rpc(view(readings, 1, "active")));
  host.send(view({ ...readings, cursor: disconnected }, 9, "retired"));
  host.send(view({ ...readings, cursor: disconnected }, 10, "retired"));
  await tick();
  assert.equal(host.calls.length, 2);
  assert.equal(host.cards().length, 3);
  host.dispose();
});

test("Desktop keeps an early snapshot across a failed initial read and only retries once", async () => {
  for (const fails of [true, false]) {
    const first = Promise.withResolvers();
    const host = await desktop(null, { reply: () => first.promise });
    host.respond(() => fails ? { ok: false } : rpc(view(readings, 1, "new")));
    host.send({ ...view({ ...readings, cursor: disconnected }, 4, "new"), locationScoped: true });
    first.resolve({ ok: false });
    await tick();
    assert.equal(host.calls.length, 2);
    assert.equal(host.cards().length, fails ? 0 : 2);
    if (fails) assert.match(JSON.stringify(host.render()), /Offline/);
    host.dispose();
  }
});

test("Desktop checks a restart during its first read and rejects a late unknown reader", async () => {
  const first = Promise.withResolvers();
  const host = await desktop(null, { reply: () => first.promise });
  const active = view(readings, 2, "active");
  host.respond(() => rpc(active));
  host.send(view(readings, 1, "active"));
  first.resolve(rpc(view({ ...readings, cursor: disconnected }, 89, "old")));
  await tick();
  assert.equal(host.cards().length, 3);
  host.send(view({ ...readings, cursor: disconnected }, 91, "unknown"));
  assert.equal(host.cards().length, 3);
  await tick();
  assert.equal(host.cards().length, 3);
  assert.deepEqual(host.calls.map(c => c[1]), ["view", "view", "view"]);
  host.dispose();
});

test("Desktop coalesces another restart while confirming a reader", async () => {
  const host = await desktop(), second = Promise.withResolvers();
  host.respond(() => second.promise);
  host.send(view(readings, 2, "b"));
  await tick();
  host.respond(() => rpc(view(readings, 1, "c")));
  host.send(view({ ...readings, copilot: disconnected }, 5, "c"));
  host.send(view(readings, 3, "c"));
  second.resolve(rpc(view(readings, 1, "b")));
  await tick();
  assert.equal(host.calls.length, 3);
  assert.deepEqual(host.cards().map(c => c.props.key), ["quota-card-cursor", "quota-card-openai"]);
  host.dispose();
});

test("the account list can discover a restart without leaving Desktop loading", async () => {
  const host = await desktop();
  host.respond(method => rpc(method === "view" ? view(readings, 1, "replacement") :
    { boot: "replacement", provider: "copilot", version: 1, rows: [{id: "1", name: "New reader"}] }));
  byKey(host.render(), "quota-copilot-list").props.onPress();
  await tick();
  assert.match(JSON.stringify(host.dialog()), /New reader/);
  assert.deepEqual(host.calls.map(c => c[1]), ["view", "accounts", "view"]);
  host.dispose();
});

test("Desktop follows the active workspace without mixing late reads or account events", async () => {
  const pending = Promise.withResolvers(), rows = Promise.withResolvers();
  const fixture = { directory: "/a" };
  const a = { ...view(readings), locationScoped: true };
  const b = { ...view({ ...readings, cursor: disconnected }, 2, "b"), locationScoped: true };
  const host = await desktop(a, fixture);
  const list = { provider: "copilot", boot: "a", version: 1, locationScoped: true, rows: [{ id: "1", name: "Project A" }] };
  host.respond((method, input, options) => {
    if (options.directory === "/b") {
      if (method === "refresh") return pending.promise;
      return method === "view" ? { ok: true, json: b } : rows.promise;
    }
    return { ok: true, json: { output: method === "accounts" ? list : a } };
  });
  byKey(host.render(), "quota-copilot-list").props.onPress();
  await tick();
  assert.match(JSON.stringify(host.dialog()), /Project A/);
  fixture.directory = "/b";
  host.navigate();
  assert.equal(host.cards().length, 0);
  await tick();
  const refreshing = host.refresh();
  await tick();
  assert.doesNotMatch(JSON.stringify(host.dialog()), /Project A/);
  host.send(a, { directory: "/a" });
  assert.equal(host.cards().length, 2);
  fixture.directory = "/a";
  host.navigate();
  await tick();
  pending.resolve({ ok: true, json: { output: b } });
  rows.resolve({ ok: false });
  await refreshing;
  await tick();
  host.send(b, { directory: "/b" });
  host.send(b, { serverId: "remote", directory: "/a" });
  host.sendAccounts({ ...list, version: 2, rows: [] }, { directory: "/b" });
  assert.match(JSON.stringify(host.dialog()), /Project A/);
  assert.equal(host.cards().length, 3);
  assert.deepEqual(host.targets.map(t => [t.server, t.directory]), [
    ["local", "/a"], ["local", "/a"], ["local", "/b"], ["local", "/b"], ["local", "/b"], ["local", "/a"], ["local", "/a"],
  ]);
  host.navigate();
  await tick();
  assert.equal(host.calls.length, 7);
  host.send({ ...b, boot: "expired" }, { directory: "/a" });
  assert.equal(host.cards().length, 3);
  await tick();
  assert.match(JSON.stringify(host.dialog()), /Project A/);
});

test("Desktop recovers from a failed workspace read and uses the server default with no workspace", async () => {
  const fixture = { directory: "/a" };
  const host = await desktop({ ...view(readings), locationScoped: true }, fixture);
  host.respond(() => ({ ok: false }));
  fixture.directory = "";
  host.navigate();
  await tick();
  assert.equal(host.cards().length, 0);
  assert.match(JSON.stringify(host.render()), /Offline/);
  host.respond(() => ({ ok: true, json: { ...view(readings, 2, "home"), locationScoped: true } }));
  await host.refresh();
  assert.equal(host.targets.at(-1).directory, undefined);
  assert.equal(host.cards().length, 3);
  host.send({ ...view({ ...readings, cursor: disconnected }, 9), locationScoped: true }, { directory: "/a" });
  assert.equal(host.cards().length, 3);
  host.send({ ...view({ ...readings, cursor: disconnected }, 3, "home"), locationScoped: true });
  assert.equal(host.cards().length, 2);
});

test("Desktop accepts shared hub events across projects on the same server only", async () => {
  const fixture = { directory: "/one" };
  const host = await desktop(view(readings), fixture);
  fixture.directory = "/two";
  host.navigate();
  await tick();
  host.send(view({ ...readings, cursor: disconnected }, 2), { serverId: "local", directory: "/one" });
  assert.equal(host.cards().length, 2);
  host.send(view(readings, 3), { serverId: "remote", directory: "/two" });
  assert.equal(host.cards().length, 2);
  fixture.server = "remote";
  host.respond(() => ({ ok: true, json: view(readings, 1, "remote") }));
  host.navigate();
  await tick();
  assert.equal(host.cards().length, 3);
  assert.equal(host.targets.at(-1).server, "remote");
});

test("a pre-restart RPC response cannot overwrite the new service view", async () => {
  const host = await desktop();
  const replacement = view({ ...readings, copilot: disconnected }, 1, "b");
  host.respond(method => {
    if (method === "view") return rpc(replacement);
    host.send(replacement);
    return { ok: true, json: view(readings, 20, "a") };
  });
  await host.refresh();
  await tick();
  assert.deepEqual(host.cards().map(c => c.props.key), ["quota-card-cursor", "quota-card-openai"]);
});

test("Desktop switches languages instantly without another usage request", async () => {
  const data = { ...view(readings), zh: buildView(readings, now, 1, "a", false, "zh") };
  const host = await desktop(data);
  const body = () => JSON.stringify(host.render());
  assert.match(body(), /Resets in 2h/);
  host.setHost("zh-CN");
  assert.match(body(), /2 小时后重置/);
  host.language("en");
  assert.doesNotMatch(body(), /[\u4e00-\u9fff]/);
  host.setHost("zh");
  assert.match(body(), /Resets in 2h/);
  host.language("auto");
  assert.match(body(), /2 小时后重置/);
  host.setHost("de-DE");
  assert.match(body(), /Resets in 2h/);
  host.language("zh");
  assert.match(body(), /2 小时后重置/);
  assert.deepEqual(host.calls, [["quota", "view"]]);
});

test("every RPC view is JSON-safe even without a reset period", () => {
  for (const locale of ["en", "zh"]) {
    for (const data of [null, readings, { cursor: { switching: true } },
      { copilot: { error: "offline" } }, { openai: { disconnected: true } }]) {
      const output = buildView(data, now, 1, "demo", false, locale);
      assert.deepEqual(JSON.parse(JSON.stringify(output)), output);
    }
  }
});

test("Desktop opens a ChatGPT browser login and associates the callback without caching the URL", async () => {
  const stages = [], finish = Promise.withResolvers();
  const url = "https://auth.openai.com/oauth/authorize?client_id=fixture&state=private-callback";
  const auth = { ...device, url, instructions: "Open the browser" };
  const host = await desktop({ ...view(readings), accountSignIn: true }, {
    request: verb => verb === "POST" ? ok(auth) : finish.promise,
  });
  host.respond((method, input) => {
    assert.equal(input.provider, "openai");
    if (method === "accounts") return rpc({ provider: "openai", boot: "a", version: 1, rows: [] });
    assert.equal(method, "signIn");
    stages.push(input.stage);
    return rpc(input.stage === "begin" ? { ok: true, label: "attempt label", ticket: "private-ticket" } : { ok: true, scope: "local" });
  });
  const operation = add(host, "openai");
  await tick();
  assert.deepEqual(host.links, [url]);
  assert.deepEqual(host.requests[0].slice(0, 3), ["POST", "/api/integration/openai/connect/oauth",
    { methodID: "chatgpt-browser", label: "attempt label" }]);
  assert.equal(host.requests[1][1], "/api/integration/openai/connect/oauth/con_fixture");
  assert.match(JSON.stringify(host.dialog()), /Add ChatGPT account/);
  assert.doesNotMatch(JSON.stringify([host.dialog(), host.render()]), /private-callback|private-ticket|attempt label/);
  finish.resolve(ok({ status: "complete" }));
  await operation; await tick();
  assert.deepEqual(stages, ["begin", "complete"]);
  assert.match(JSON.stringify(host.notices), /ChatGPT connected.*this OpenCode server only/);
  assert.doesNotMatch(JSON.stringify(host.notices), /private-callback|private-ticket|attempt label/);
});

test("Desktop rejects non-OpenAI authorization pages and cancels the original attempt", async () => {
  for (const url of ["https://auth.openai.com.example.invalid/oauth/authorize?redirect=1",
    "https://auth.openai.com/oauth/authorize?state=x#fragment", "https://example.invalid/oauth/authorize?state=x"]) {
    const host = await desktop(view(readings), {
      request: method => method === "POST" ? ok({ ...device, url }) : ok(null),
    });
    host.respond(() => rpc({ provider: "openai", boot: "a", version: 1, rows: [] }));
    await add(host, "openai"); await tick();
    assert.deepEqual(host.links, []);
    assert.equal(host.requests.at(-1)[0], "DELETE");
    assert.match(JSON.stringify(host.dialog()), /Could not get a ChatGPT sign-in link/);
  }
});

test("Desktop confirms a local ChatGPT removal against its own server and checks the new inventory", async () => {
  let connected = true;
  const actions = [];
  const host = await desktop(view(readings), {
    choose: () => "remove",
    confirm: ({ body }) => { assert.match(body, /this OpenCode server only/); return true; },
    request: (verb, route, _, opts) => {
      assert.equal(opts.server, "local");
      assert.equal(opts.directory, "fixture");
      if (verb === "GET" && route === "/api/integration/openai") {
        return ok({ id: "openai", connections: connected ? [
          { type: "credential", method: "oauth", label: "Native", id: "fixture_id" },
        ] : [] });
      }
      if (verb === "DELETE" && route === "/api/credential/fixture_id") {
        connected = false;
        return { ok: true, status: 204 };
      }
      return { ok: false };
    },
  });
  const row = { id: "row", name: "Example", scope: "local", canRemove: true };
  host.respond((method, input) => {
    if (method === "accounts") return rpc({ provider: "openai", boot: "a", version: connected ? 1 : 2, rows: connected ? [row] : [] });
    assert.equal(method, "remove");
    actions.push(input.stage);
    return rpc(input.stage === "prepare" ? { ok: true, ticket: "pending", summary: {
      provider: "openai", scope: "local", name: "Example", connectionLabel: "Native", disconnectCount: 1, linkedCount: 1,
    } } : { ok: true, scope: "local" });
  });
  byKey(host.cards()[2], "quota-openai-list").props.onPress(); await tick();
  await byKey(host.dialog(), "quota-account-row").props.onContextMenu({ x: 0, y: 0 }); await tick();
  assert.deepEqual(actions, ["prepare", "confirm"]);
  assert.deepEqual(host.requests.map(r => r[0]), ["GET", "DELETE", "GET"]);
  assert.match(JSON.stringify(host.notices), /Removed Example from this server/);
  assert.doesNotMatch(JSON.stringify([host.dialog(), host.notices]), /fixture_id|Native|all devices/);
});

test("Desktop rejects delayed pushes from a retired boot without clearing another provider", async () => {
  const host = await desktop();
  const current = view({ ...readings, copilot: disconnected }, 1, "second");
  host.respond(() => rpc(current));
  host.send(current);
  await tick();
  host.send(view({ ...readings, cursor: disconnected }, 90, "a"));
  await tick();
  assert.equal(host.calls.length, 2);
  assert.deepEqual(host.cards().map(c => c.props.key), ["quota-card-cursor", "quota-card-openai"]);
  host.send(view(readings, 2, "second"));
  assert.equal(host.cards().length, 3);
});

test("a disposed Desktop window cannot restart polling or react to a reconnect", async () => {
  const timers = [];
  const host = await desktop(view(readings), {delay: (seconds, fn) => timers.push(fn)});
  host.dispose();
  timers.shift()();
  host.reconnect();
  await tick();
  assert.equal(timers.length, 0);
  assert.deepEqual(host.calls, [["quota","view"]]);
});

test("an older failed list read cannot mark a newer account snapshot unavailable", async () => {
  const host = await desktop();
  const pending = Promise.withResolvers();
  host.respond(() => pending.promise);
  byKey(host.render(), "quota-copilot-list").props.onPress();
  await tick();
  host.sendAccounts({boot:"a", provider:"copilot", rows:[{id:"r", name:"Latest", percentText:"82%"}], version:3});
  pending.resolve({ok:false});
  await tick();
  assert.match(JSON.stringify(host.dialog()), /Latest/);
  assert.doesNotMatch(JSON.stringify(host.dialog()), /Could not load accounts/);
});

for (const interruption of ["menu", "prompt", "save"]) test("a late Copilot "+interruption+" cannot modify an open Grok Build picker", async () => {
  const pending = Promise.withResolvers(), edits = [];
  const host = await desktop(view(readings), {
    choose: () => interruption === "menu" ? pending.promise : "rename",
    prompt: () => interruption === "prompt" ? pending.promise : "Renamed",
  });
  host.respond((method, input) => {
    if (method === "edit") { edits.push(input.provider); return pending.promise; }
    return rpc({boot:"a",provider:input.provider,version:1,
      rows:[{id:"overlapping",name:input.provider+" login",canRename:true,percentText:"77%"}]});
  });
  byKey(host.render(), "quota-copilot-list").props.onPress();
  await tick();
  const editing = byKey(host.dialog(), "quota-account-overlapping").props.onContextMenu({x:1,y:1});
  await tick();
  byKey(host.render(), "quota-cursor-list").props.onPress();
  await tick();
  const before = JSON.stringify(host.dialog());
  pending.resolve(interruption === "menu" ? "rename" : interruption === "prompt" ? "Renamed" : rpc({ok:true,name:"Renamed"}));
  await editing;
  assert.deepEqual(edits, interruption === "save" ? ["copilot"] : []);
  assert.match(before, /cursor login/);
  assert.doesNotMatch(before, /Saving|Renamed/);
  assert.match(JSON.stringify(host.dialog()), /cursor login/);
});

test("a hub restart during reconnect reloads only the open provider, exactly once", async () => {
  const host = await desktop();
  let boot = "a";
  const reads = [];
  host.respond((method, input) => {
    if (method === "view") return rpc(view(readings, 1, boot));
    reads.push(input.provider);
    return rpc({provider:input.provider, boot, version:1, rows:[{id:"row", name:boot+" login"}]});
  });
  byKey(host.render(), "quota-copilot-list").props.onPress();
  await tick();
  reads.length = 0;
  boot = "second";
  host.reconnect();
  await tick();
  assert.deepEqual(reads, ["copilot"]);
  assert.match(JSON.stringify(host.dialog()), /second login/);
  reads.length = 0;
  host.reconnect();
  await tick();
  assert.deepEqual(reads, ["copilot"]);
});

test("desktop list activity does not invalidate the sidebar, but a balance update does", async () => {
  const host = await desktop();
  const list = {provider:"copilot",boot:"a",version:1,rows:[]};
  host.respond(() => rpc(list));
  byKey(host.render(), "quota-copilot-list").props.onPress();
  await tick();
  host.sendAccounts({...list,version:2,rows:[{id:"login",name:"Copilot"}]});
  assert.match(JSON.stringify(host.dialog()), /Copilot/);
  host.dismiss();
  assert.equal(host.panelUpdates(), 0);
  host.send(view({...readings, copilot:disconnected},2));
  assert.equal(host.panelUpdates(), 1);
});
