import {mock, test, expect} from "bun:test"
mock.module("@opencode/plugin/tui",()=>({Plugin:{define:fn=>fn}}))
mock.module("solid-js",()=>({
 createSignal:(initial)=>{let value=initial;return [()=>value,next=>{value=typeof next==="function"?next(value):next}]},
 createMemo:fn=>fn,
 Index:()=>null,Show:()=>null,For:()=>null,
}))
mock.module("react/jsx-dev-runtime",()=>({jsxDEV:(kind,props)=>({kind,props}),Fragment:()=>null}))
const {default:terminal}=await import("../tui.tsx")
const tick=()=>new Promise(r=>setTimeout(r,0))
const dialog={boot:"test",version:1,provider:"copilot",rows:[
 {id:"1",name:"Example",secondaryLabel:"Extra",editable:true,active:false},
 {id:"2",name:"Other",active:true},
]}
function serve(list=()=>dialog, extra:any={}){
 const calls=[],toasts=[],edits=[]
 const listeners=new Map()
 const settings={open:true,showNames:false}
 let commands,select
 const methods={
  view:async()=>{calls.push("view");return extra.read ? extra.read() : {boot:"test",seq:1,...extra.view}},
  accounts:async input=>{calls.push("accounts");return list(input)},
  edit:async input=>{edits.push(input);return extra.edit?.(input) ?? {ok:true,name:input.name}},
  events:{on:(event,fn)=>{listeners.set(event,fn);return ()=>listeners.delete(event)}},
  signIn:extra.signIn,remove:extra.remove,select:extra.select,
 }
 const stop=terminal.setup({
   storage:{store:()=>[settings, async fn=>fn(settings)]},client:{rpc:()=>methods,integration:extra.integration,credential:extra.credential},
   location:{directory:"test"},
   theme:{text:{base:"base",muted:"muted",feedback:{success:{base:"green"}}}},
   ui:{slot:()=>()=>{},toast:{show:v=>toasts.push(v)},dialog:{select:async v=>{select=v},set(){},prompt:async()=>" New name ",...extra.dialog}},
   keymap:{layer:f=>commands=()=>{const layer=f();return layer.mode==='global'?layer.commands:[]}},
 })
 const cmd=id=>commands().find(x=>x.slash.name===id)
 return {cmd, settings,calls,toasts,edits,stop, dialog:()=>select,send:(event,data,directory?)=>listeners.get(event)?.({data,directory})}
}
for(const provider of ["copilot","cursor","openai"])test(`terminal: ${provider} sign-in confirms the original row without selecting another login`,async()=>{
  process.env.LC_ALL="en_US"
  const stages:any[]=[], requests:any[]=[]
  const list=()=>({...dialog,provider,rows:[{id:"row",name:"Account",canRelogin:true,active:true,state:"error"}]})
  const t=serve(list,{
    view:{accountSignIn:true},dialog:{show(){},clear(){}},
    signIn:async input=>{
      stages.push(input)
      if (input.stage==='begin') return {ok:true,ticket:'opaque',label:'example'}
      return {ok:true}
    },
    integration:{oauth:{
      async connect(input){requests.push(input);return {data:{attemptID:"con_mock",mode:"auto",url:provider==="openai"?"https://auth.openai.com/oauth/authorize?challenge=synthetic":provider==="cursor"?"https://cursor.com/loginDeepControl?challenge=synthetic":"https://github.com/login/device",instructions:"Enter code: TEST-ONLY",time:{created:Date.now(),expires:Date.now()+600000}}}},
      async status(){return {data:{status:"complete"}}},
    }},
  })
  try{
    await tick();t.cmd("quota-"+provider).run();await tick()
    t.dialog().actions.find(a=>a.title==="Sign in again").onTrigger("row");await tick()
    expect(stages).toEqual([{provider,stage:"begin",id:"row"},{provider,stage:"complete",ticket:"opaque"}])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({integrationID:provider==="copilot"?"github-copilot":provider,label:"example",location:{directory:"test"}})
    expect(t.toasts.at(-1).variant).toBe("success")
    expect(JSON.stringify(t.toasts)).not.toMatch(/TEST-ONLY|challenge|opaque/)
  }finally{t.stop()}
})

test("terminal: closing during connect cancels the ticket and any late attempt",async()=>{
  const stages=[], cancelled=[];let dismiss,finish
  const t=serve(()=>dialog,{
    view:{accountSignIn:true},dialog:{show(_,fn){dismiss=fn},clear(){}},
    signIn:async input=>{stages.push(input.stage);return {ok:true,ticket:"temporary",label:"example"}},
    integration:{oauth:{connect:()=>new Promise(r=>{finish=r}),cancel:async input=>cancelled.push(input.attemptID)}},
  })
  try {
    await tick();t.cmd("quota-copilot").run();await tick()
    t.dialog().actions.find(a=>a.bind==="ctrl+a").onTrigger();await tick()
    dismiss();finish({data:{attemptID:"con_late"}});await tick()
    expect(stages).toEqual(["begin","cancel"])
    expect(cancelled).toEqual(["con_late"])
    expect(t.toasts).toHaveLength(0)
  } finally {t.stop()}
})

for(const provider of ['copilot','cursor'])test(`terminal shows the actual different user and keeps the reason visible (${provider})`,async()=>{
  process.env.LC_ALL='zh_CN'
  const notices=[],stages=[];let dismiss
  const rows=[{id:'original',name:'Sample',canRelogin:true}]
  const t=serve(()=>({...dialog,provider,rows}),{view:{accountSignIn:true},
    dialog:{show(){},clear(){},alert:spec=>{notices.push(spec);return new Promise(resolve=>{dismiss=resolve})}},
    signIn:async req=>{stages.push(req.stage);return req.stage==='begin'?{ok:true,ticket:'local-ticket',label:'temporary'}:
      {ok:false,code:'USER_MISMATCH',actual:{name:'Different Bot',login:'different-login'},error:'internal'}},
    integration:{oauth:{connect:async()=>({data:{attemptID:'con_sample',mode:'auto',instructions:'Enter code: TEST-ONLY',
      url:provider==='cursor'?'https://cursor.com/loginDeepControl?mode=fixture':'https://github.com/login/device',time:{created:Date.now(),expires:Date.now()+600000}}}),status:async()=>({data:{status:'complete'}})}}})
  try{
    await tick();t.cmd('quota-'+provider).run();await tick()
    t.dialog().actions.find(a=>a.bind==='ctrl+l').onTrigger('original');await tick()
    expect(stages).toEqual(['begin','complete','cancel']);expect(t.calls).toEqual(['view','accounts'])
    expect(notices[0].message).toMatch(/Different Bot.*different-login.*均已保留/);expect(JSON.stringify(notices)).not.toMatch(/local-ticket|temporary|internal|mode=fixture/)
    dismiss();await tick();expect(t.calls).toEqual(['view','accounts','accounts'])
  }finally{t.stop()}
})

for (const provider of ['copilot','cursor'])for(const status of ['saved','started','failed'])
test(`terminal ${provider} saves and shares sign-ins without a team prerequisite: ${status}`,async()=>{
  process.env.LC_ALL='en_US'
  const stages=[],alerts=[],requests=[]
  const rows=[{id:'target',name:'Record',canRelogin:true,needsSignIn:true},
    {id:'active',name:'My Bot',active:true,available:true}]
  const t=serve(()=>({...dialog,provider,rows}),{view:{accountSignIn:true},
    dialog:{show(){},clear(){},alert:async input=>alerts.push(input)},
    signIn:async input=>{
      stages.push(input.stage)
      if(input.stage==='begin')return {ok:true,ticket:'unique',label:'temporary'}
      return {ok:true,shared:status!=='failed',published:status==='started'}
    },integration:{oauth:{connect:async input=>{requests.push(input);return {data:{attemptID:'con_mock',mode:'auto',instructions:'Enter code: TEST-ONLY',
      url:provider==='cursor'?'https://cursor.com/loginDeepControl?mode=fixture':'https://github.com/login/device',
      time:{created:Date.now(),expires:Date.now()+600000}}}},status:async()=>({data:{status:'complete'}})}}})
  try {
    await tick();t.cmd('quota-'+provider).run();await tick()
    expect(t.dialog().options.find(r=>r.value==='active').description).toContain('Available')
    t.dialog().actions.find(a=>a.bind==='ctrl+l').onTrigger('target');await tick()
    expect(t.toasts.at(-1).title).toContain('Sign in again: Record')
    expect(t.toasts.at(-1).message).toContain(status==='failed'?'not confirmed':status==='started'?'sync started':'automatic sync to all')
    expect(t.toasts.at(-1).variant).toBe(status==='failed'?'warning':'success')
    expect(t.calls).toEqual(['view','accounts','accounts'])
    expect(stages).toEqual(['begin','complete']);expect(requests).toHaveLength(1)
    expect(JSON.stringify([alerts,t.toasts])).not.toMatch(/internal|unique|Local only|only on this device/)
  } finally {t.stop()}
})

test('terminal distinguishes login reception from account details and does not select prematurely',async()=>{
  process.env.LC_ALL='zh_CN'
  const requests=[],dialogs=[]
  const t=serve(()=>({...dialog,provider:'cursor',rows:[{id:'first',name:'Bot',available:false,canEditGMID:true}]}),{
    select:input=>requests.push(input),dialog:{select:async spec=>{dialogs.push(spec);return dialogs.length===1?'first':undefined}}})
  try {
    await tick();t.cmd('quota-cursor').run();await tick()
    expect(dialogs.at(-1).options[0].description).toContain('接收登录中');expect(requests).toHaveLength(0)
    expect(t.toasts.at(-1).message).toContain('正在接收完整登录')
  } finally {t.stop()}
})

test("terminal opening the picker at startup waits for the confirmed reader", async () => {
  const first = Promise.withResolvers()
  const t = serve(() => dialog, { read: () => first.promise })
  try {
    t.send("accounts", { ...dialog, boot: "old", version: 55, rows: [] }, "test")
    t.send("updated", { boot: "old", seq: 55 }, "test")
    t.send("accounts", { ...dialog, version: 2, rows: [...dialog.rows].reverse() }, "test")
    t.cmd("quota-copilot").run()
    await tick()
    expect(t.dialog()).toBeUndefined()
    first.resolve({ boot: "test", seq: 1 })
    await tick()
    expect(t.dialog().options[0].title).toBe("Other")
    expect(t.calls).toEqual(["view", "accounts"])
  } finally { t.stop() }
})

test("terminal opens the requested list when that list discovers a restart", async () => {
  let boot = "old"
  const t = serve(() => dialog, { read: () => ({ boot, seq: 1 }) })
  try {
    await tick()
    boot = "test"
    t.cmd("quota-copilot").run()
    await tick()
    expect(t.dialog().options[0].title).toBe("Example")
    expect(t.calls).toEqual(["view", "accounts", "view"])
  } finally { t.stop() }
})

test("terminal ignores quota events from another project and confirms a changed reader", async () => {
  const t = serve(() => dialog, { view: { locationScoped: true } })
  try {
    await tick()
    t.cmd("quota-copilot").run()
    await tick()
    const picker = t.dialog()
    const list = { ...dialog, locationScoped: true, version: 2, rows: [...dialog.rows].reverse() }
    t.send("accounts", list, "other")
    t.send("updated", { boot: "elsewhere", seq: 4, locationScoped: true }, "other")
    expect(picker.options[0].title).toBe("Example")
    expect(t.calls).toEqual(["view", "accounts"])
    t.send("updated", { boot: "old", seq: 5, locationScoped: true }, "test")
    await tick()
    expect(t.calls).toEqual(["view", "accounts", "view"])
    t.send("accounts", list, "test")
    expect(picker.options[0].title).toBe("Other")
  } finally { t.stop() }
})

test('terminal renders remote roster updates in an already open picker',async()=>{
  process.env.LC_ALL='zh_CN'
  const rows=[{id:'first',name:'Bot before',available:false,canEditGMID:true}]
  const t=serve(()=>({...dialog,provider:'cursor',rows}))
  try {
    await tick();t.cmd('quota-cursor').run();await tick()
    const picker=t.dialog();expect(picker.options[0].description).toContain('接收登录中')
    t.send('accounts',{...dialog,provider:'cursor',version:2,rows:[{...rows[0],name:'Bot after',available:true,secondaryLabel:'abcdef',canPause:true}]})
    expect(picker.options[0].title).toBe('Bot after');expect(picker.options[0].description).toContain('已收录')
    expect(picker.actions.some(a=>a.bind==='ctrl+t')).toBeTrue()
    t.send('accounts',{...dialog,provider:'cursor',version:3,rows:[]});expect(picker.options).toHaveLength(0)
  } finally {t.stop()}
})

for(const provider of ['copilot','cursor','openai']) for(const lang of ['zh_CN','en_US'])
test(`terminal ${lang} ${provider} removal uses one all-device confirmation`,async()=>{
  process.env.LC_ALL=lang
  const calls=[],dialogs=[]
  const rows=[{id:'record',name:'Example',canRemove:true}]
  const t=serve(()=>({...dialog,provider,rows}),{dialog:{
    select:async spec=>{dialogs.push(spec);return undefined},
    confirm:async spec=>{dialogs.push(spec);return false},
  },remove:async request=>{
    calls.push(request);return {ok:true,ticket:'fixture',summary:{provider,name:'Example',scope:'shared',linkedCount:0,disconnectCount:0,
      effect:'仅断开本机这条连接。同步后各设备将从列表隐藏此账号，停止选号、轮换和续期。保留其他设备登录和历史连接。'}}
  }})
  try{
    await tick();t.cmd('quota-'+provider).run();await tick();dialogs[0].actions.find(a=>a.bind==='ctrl+d').onTrigger('record');await tick()
    expect(calls.map(r=>r.stage)).toEqual(['prepare','cancel'])
    expect(dialogs.filter(d=>d.message)).toHaveLength(1);expect(dialogs[1].title).toContain('Example');expect(t.toasts.length).toBe(0)
    expect(dialogs[1].message).toContain(lang==='zh_CN'?'所有自动同步电脑':'every automatically synced device')
    expect(dialogs[1].message).not.toMatch(/stay signed in|only: 1|其他电脑不变/)
    expect(calls[0].scope).toBe('shared')
  }finally{t.stop()}
})
test("all account lists rename a fresh login, and a failed refresh is reported",async()=>{
 process.env.LC_ALL="en_US.utf8"
 let failed=false
 const t=serve(({provider})=>failed?{ok:false,error:"offline"}:{boot:"test",version:1,provider,
  rows:[{id:"1",name:"Example",canRename:true,editable:false}]})
 try {
  await tick()
  for(const provider of ["copilot","cursor","openai"]) {
   t.cmd("quota-"+provider).run()
   await tick()
   expect(t.dialog().actions.map(a=>a.title)).toEqual(["Refresh","Rename"])
   t.dialog().actions[1].onTrigger("1")
   await tick()
   expect(t.edits.at(-1)).toMatchObject({provider,id:"1",action:"rename"})
   expect(t.toasts.at(-1).message).toBe("Renamed to New name")
  }
  failed=true
  t.dialog().actions[0].onTrigger()
  await tick()
  expect(t.toasts.at(-1)).toMatchObject({message:"offline",variant:"error"})
 } finally {t.stop()}
})
test("terminal uses environment precedence, auto-cycle, explicit language and localized account actions",async()=>{
 process.env.LC_ALL="C.UTF-8"
 process.env.LC_MESSAGES="zh_CN.UTF-8"
 process.env.LANG="en.UTF-8"
 const t=serve()
 try {
  expect(t.cmd("quota").title).toBe("刷新额度")
  const language=t.cmd("quota-language")
  expect(language.slash.arguments).toBe(true)
  language.run()
  await tick()
  expect(t.settings.language).toBe("en")
  expect(t.cmd("quota").title).toBe("Refresh quota")
  language.run("invalid")
  expect(t.settings.language).toBe("en")
  language.run("zh")
  language.run()
  await tick()
  expect(t.settings.language).toBe("auto")
  expect(t.cmd("quota").title).toBe("刷新额度")
  language.run(" EN ")
  await tick()
  expect(t.calls).toEqual(["view"])
  t.cmd("quota-copilot").run()
  await tick()
  expect(t.dialog().title).toBe("Copilot accounts")
  expect(t.dialog().actions.map(a=>a.title)).toEqual(["Refresh","Pause or resume","Rename"])
   expect(t.dialog().placeholder).toContain('Highest remaining percentage first')
   expect(t.dialog().options.map(o=>o.title)).toEqual(["Example","Other"])
   expect(t.dialog().options[0].description).toBe("Extra")
   expect(t.dialog().options[1].description).toBe("Active")
   t.send('accounts',{...dialog,version:3,rows:dialog.rows.toReversed()})
   t.send('accounts',{...dialog,version:2})
   expect(t.dialog().options.map(o=>o.title)).toEqual(["Other","Example"])
  expect(t.calls).toEqual(["view","accounts"])
 } finally {t.stop()}
})
test("LC_ALL overrides lower-priority language settings",()=>{
 process.env.LC_ALL="en_US.utf8"
 process.env.LC_MESSAGES="zh_CN.UTF-8"
 process.env.LANG="zh"
 const t=serve()
 try {expect(t.cmd("quota").title).toBe("Refresh quota")} finally {t.stop()}
})

test("terminal local removal stays on the bound OpenCode client",async()=>{
  process.env.LC_ALL="en_US"
  const actions:any[]=[], removed:any[]=[]
  const provider="openai"
  const t=serve(()=>({...dialog,provider,rows:removed.length ? [] : [{id:"row",name:"Example",scope:"local",canRemove:true}]}),{
    integration:{get:async({integrationID,location})=>{
      expect(location.directory).toBe("test")
      return {data:{id:integrationID,connections:removed.length ? [] : [
        {type:"credential",method:"oauth",id:"fixture_id",label:"Native"},
      ]}}
    }},
    credential:{remove:async input=>removed.push(input)},
    dialog:{confirm:async ({message})=>message.includes("this OpenCode server only")},
    remove:async input=>{
      actions.push(input.stage)
      if(input.stage==="prepare") return {ok:true,ticket:"pending",summary:{
        provider,scope:"local",name:"Example",connectionLabel:"Native",linkedCount:1,disconnectCount:1,
      }}
      return {ok:true,scope:"local"}
    },
  })
  try{
    await tick();t.cmd("quota-openai").run();await tick()
    t.dialog().actions.find(a=>a.bind==="ctrl+d").onTrigger("row")
    await tick()
    expect(actions).toEqual(["prepare","confirm"])
    expect(removed).toEqual([{credentialID:"fixture_id",location:{directory:"test"}}])
    expect(t.toasts.at(-1).message).toBe("Removed Example from this server")
    expect(t.dialog().options.length).toBe(0)
  }finally{t.stop()}
})

test("a delayed Copilot response cannot replace an open Grok Build picker", async () => {
  process.env.LC_ALL = "en_US"
  const pending = Promise.withResolvers()
  const t = serve(({provider}) => provider === "copilot" ? pending.promise : {...dialog,provider})
  try {
    t.cmd("quota-copilot").run()
    t.cmd("quota-cursor").run()
    await tick()
    const latest = t.dialog()
    expect(latest.title).toBe("Grok Build accounts")
    pending.resolve(dialog)
    await tick()
    expect(t.dialog()).toBe(latest)
  } finally {t.stop()}
})

test("after disposal a pending account request must not open a terminal picker", async () => {
  const pending = Promise.withResolvers()
  const t = serve(() => pending.promise)
  t.cmd("quota-copilot").run()
  t.stop()
  pending.resolve(dialog)
  await tick()
  expect(t.dialog()).toBeUndefined()
})

test("a rename prompt cannot restore the wrong terminal picker or send an edit after switching providers", async () => {
  process.env.LC_ALL = "en_US"
  const pending = Promise.withResolvers()
  const t = serve(({provider})=>({...dialog,provider}), {dialog:{prompt:()=>pending.promise}})
  try {
    t.cmd("quota-copilot").run()
    await tick()
    t.dialog().actions.find(action=>action.bind==="ctrl+e").onTrigger("1")
    t.cmd("quota-cursor").run()
    await tick()
    pending.resolve("New name")
    await tick()
    expect(t.edits).toHaveLength(0)
    expect(t.dialog().title).toBe("Grok Build accounts")
  } finally { t.stop() }
})

test("the terminal reuses a confirmed list after editing instead of polling it again", async () => {
  const t = serve(undefined, {edit:({name})=>({ok:true,name,list:{...dialog,version:2,rows:[{id:"1", name}]}})})
  try {
    t.cmd("quota-copilot").run()
    await tick()
    t.dialog().actions.find(action=>action.bind==="ctrl+e").onTrigger("1")
    await tick()
    expect(t.calls).toEqual(["view","accounts"])
    expect(t.dialog().options[0].title).toBe("New name")
  } finally { t.stop() }
})
