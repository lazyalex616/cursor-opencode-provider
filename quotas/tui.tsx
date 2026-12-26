// Terminal part: the quota section in the session sidebar, written like OpenCode's
// own sidebar sections (packages/tui/src/feature-plugins/sidebar/mcp.tsx), and the
// account lists in OpenCode's own select dialog. It draws what the server part
// publishes over the `quota` RPC and never reads quota or credentials itself.
// The host compiles this TSX with its Solid transform; nothing is built here.
import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, For, Index, Show } from "solid-js"
import { QUOTA_RPC } from "./rpc.js"
import * as login from "./gui/signin.js"
import * as clock from "./gui/snapshot.js"
import * as operations from "./gui/actions.js"

/** Bar cells, inside the sidebar's 42 columns and its padding. */
const BAR_WIDTH = 36
// Clients call `view` this often so the server knows someone is watching.
const KEEPALIVE_MS = 120_000
function terminalLanguage() {
  let system = ""
  try { system = Intl.DateTimeFormat().resolvedOptions().locale } catch {}
  for (const locale of [process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG, system]) {
    if (!locale || /^(?:C|POSIX)(?:[.@]|$)/i.test(locale)) continue
    return /^zh(?:[-_.@]|$)/i.test(locale) ? "zh" : "en"
  }
  return "en"
}

export default Plugin.define({
  id: "quota-sidebar",
  setup(ctx) {
    const [settings, updateSettings] = ctx.storage.store("quota-sidebar", { initial: { open: true, showNames: false, language: "auto" } })
    const open = () => settings.open !== false
    const showNames = () => settings.showNames === true
    const automatic = terminalLanguage()
    const locale = () => settings.language === "en" || settings.language === "zh" ? settings.language : automatic
    const tr = (zh: string, en: string) => locale() === "zh" ? zh : en
    const translated = (data: any, field: string) =>
      data && (data[field + tr("Zh", "En")] || data[field]) || ""
    const [snapshot, setView] = createSignal<any>(null)
    const [elapsed, advance] = createSignal(0)
    let deadline: ReturnType<typeof setTimeout> | undefined
    const local = clock.snapshots(Date.now, (ms: number, fn: () => void) => {
      clearTimeout(deadline)
      deadline = setTimeout(fn, ms)
    }, () => advance(n => n + 1))
    const view = createMemo(() => { elapsed(); return local.localized(snapshot(), locale()) })
    const [failed, setFailed] = createSignal(false)
    const [rawLists, setLists] = createSignal<Record<string, any>>({})
    const listOf = (provider: string) => {
      const raw = rawLists()[provider]
      return raw?.[locale()] || raw
    }
    const quota = ctx.client.rpc(QUOTA_RPC)
    let disposed = false, picker = 0
    let signingIn: any
    const supportsSignIn = () => snapshot()?.accountSignIn && ctx.client.integration?.oauth && typeof quota.signIn === "function"

    const muted = () => ctx.theme.text.muted
    const base = () => ctx.theme.text.base
    const ink = (tone?: string) => {
      const text = ctx.theme.text
      if (tone === "danger") return text.feedback.error.base
      if (tone === "warning") return text.feedback.warning.base
      if (tone === "normal") return text.feedback.success.base
      return text.muted
    }
    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info", title?: string) =>
      ctx.ui.toast.show({ title, message, variant })

    // A restarted service starts its sequence again; a late answer must not undo a newer push.
    const acceptView = (next: any) => {
      if (!next?.boot) return
      if (snapshot()?.boot === next.boot && snapshot().seq > next.seq) return
      if (snapshot() && snapshot().boot !== next.boot) setLists({})
      setFailed(false)
      setView(next)
      local.watch(next)
    }
    const acceptList = (next: any) => {
      if (!next?.provider || !next.boot || (snapshot()?.boot && snapshot().boot !== next.boot)) return
      setLists((all) => {
        const old = all[next.provider]
        if (old && old.boot === next.boot && next.version < old.version) return all
        return { ...all, [next.provider]: next }
      })
    }
    const loadView = async (method: "view" | "refresh") => {
      const before = snapshot()
      try {
        const next: any = await quota[method]({})
        if (before !== snapshot() && snapshot()?.boot !== next.boot) return
        acceptView(next)
      } catch {
        if (before === snapshot()) setFailed(true)
      }
    }

    const stopView = quota.events.on("updated", (event: any) => acceptView(event.data))
    const stopLists = quota.events.on("accounts", (event: any) => acceptList(event.data))
    void loadView("view")
    const keepalive = setInterval(() => void loadView("view"), KEEPALIVE_MS)

    // ── Account lists ───────────────────────────────────────────────
    const rowOf = (provider: string, id: string) => {
      const row = listOf(provider)?.rows?.find((r: any) => r.id === id)
      return row && { ...row, ...row[locale()] }
    }

    // Older hosts expose rename and pause together as editable.
    const canRename = (row: any) => row.canRename ?? row.editable
    const canPause = (row: any) => row.canPause ?? row.editable

    // Keep the device code or browser URL in the transient dialog only.
    // Closing the dialog retires both the host attempt and its account ticket.
    function stopSignIn() {
      const previous = signingIn
      signingIn = undefined
      if (previous) void login.cancel(previous)
    }

    const providerTitle = (provider: string) => view()?.providers?.find((c: any) => c.key === provider)?.title ||
      (provider === "copilot" ? "Copilot" : provider === "openai" ? "ChatGPT" : "Grok Build")

    async function remove(provider:string,id:string) {
      const row=rowOf(provider,id)
      if (!row?.canRemove || signingIn) return
      const boot=snapshot()?.boot, server=ctx.client
      const location = ctx.location ? {directory: ctx.location.directory} : undefined
      const current=()=>!disposed && boot===snapshot()?.boot && ctx.client===server
      try {
        const result=await operations.remove({provider,row,tr,current,update:acceptList,
          confirm:(title:string,message:string,confirm:string)=>ctx.ui.dialog.confirm({title,message,label:{confirm,cancel:tr("取消","Cancel")}}),
          call:(input:any)=>quota.remove(input),
          connections:async (integrationID:string)=>(await server.integration.get({integrationID,location})).data,
          disconnect:(credentialID:string)=>server.credential.remove({credentialID,location}),
          reload:async ()=>{ const list=await quota.accounts({provider}); if (current()) acceptList(list) },
        })
        if (!current()) return
        if (result.ok) toast(result.scope === "local"
          ? tr(`已从当前服务移除 ${row.name}`, `Removed ${row.name} from this server`)
          : tr(`已提交从所有电脑删除 ${row.name}`,`Removal of ${row.name} submitted for all devices`), "success")
        else if (result.error) toast(result.error,"error")
        present(provider)
      } catch { toast(operations.removalError("UNAVAILABLE",tr),"error") }
    }

    async function signIn(provider: string, row?: any) {
      if (signingIn || !supportsSignIn() || (row && !row.canRelogin) || listOf(provider)?.busy) return
      const method = login.methods[provider]
      if (!method) return
      const server = ctx.client
      const oauth = server.integration.oauth
      const location = ctx.location ? {directory: ctx.location.directory} : undefined
      const input = {integrationID: method.integrationID, location}
      const flow: any = {provider, target: row}
      signingIn = flow
      const title = row ? tr(`重新登录 ${row.name}`, `Sign in again: ${row.name}`)
        : tr(`添加 ${providerTitle(provider)} 账号`, `Add ${providerTitle(provider)} account`)
      const [step, setStep] = createSignal<{url?: string, code?: string, message?: string}>({})
      ctx.ui.dialog.show(() => (
        <box gap={1} paddingLeft={2} paddingRight={2}>
          <text fg={base()}><b>{title}</b></text>
          <Show when={row}><text fg={muted()}>{tr("请确认登录原账号。", "Sign in to the original account.")}</text></Show>
          <text fg={muted()}>{step().message || tr("正在开始登录…", "Starting sign-in…")}</text>
          <Show when={step().url}>
            <text fg={base()}><a href={step().url!}>{tr("打开登录网页", "Open sign-in page")}</a></text>
            <Show when={step().code}><text fg={base()}>{step().code}</text></Show>
          </Show>
          <text fg={muted()}>{tr("按 Esc 取消", "Esc to cancel")}</text>
        </box>
      ), () => { if (signingIn === flow) stopSignIn() })
      const result = await login.run(flow, {
        now: Date.now, wait: () => new Promise(resolve => setTimeout(resolve, 1000)),
        ready: () => ctx.client === server,
        current: () => signingIn === flow,
        changed: () => setStep({url:flow.url, code:flow.code, message:login.progress(flow,tr)}),
        associate: (request: object) => quota.signIn({provider,...request}, {location}),
        async request(verb: string, attemptID: string, body: any) {
          try {
            const json = verb === "POST" ? await oauth.connect({...input,...body})
              : verb === "DELETE" ? await oauth.cancel({...input,attemptID}) : await oauth.status({...input,attemptID})
            return {ok:true,json}
          } catch (error: any) {
            return {ok:false,status:error?.status || error?.response?.status || 0,json:{_tag:error?._tag}}
          }
        },
      })
      if (signingIn !== flow) return
      signingIn = undefined
      ctx.ui.dialog.clear()
      if (result.ok) {
        const linked = result.result?.reused
        toast(login.scopeNote(provider,result.result,tr) || tr("已核对账号", "Account confirmed"),
          result.result?.shared === false ? "warning" : "success",
          linked ? tr(`已关联当前登录：${row.name}`, `Active sign-in linked to ${row.name}`) : title)
      }
      else {
        const message = login.issue(result,tr,translated(result.result, "error"))
        if (ctx.ui.dialog.alert) await ctx.ui.dialog.alert({title,message})
        else toast(message,"error",title)
        if (disposed || ctx.client !== server) return
      }
      await showAccounts(provider)
    }

    // The host maps plugin options when rendering the dialog. Keep option order
    // and available actions reactive, including the first completed readings.
    const footer = (provider: string, id: string) => () => {
      const r = rowOf(provider, id)
      if (!r) return ""
      if(r.available===false)return <span style={{fg:muted()}}>{tr('正在接收完整登录…','Receiving complete sign-in…')}</span>
      if (r.state === "paused") return <span style={{ fg: muted() }}>{tr("暂停查询", "Paused")}</span>
      if (r.state === "loading" && !r.cached) return <span style={{ fg: muted() }}>{tr("查询中…", "Loading…")}</span>
      if (r.state === "error") return <span style={{ fg: ink("danger") }}>{r.detail || tr("读取失败", "Unavailable")}</span>
      return [
        r.amount ? <span style={{ fg: muted() }}>{`${r.amount}  `}</span> : null,
        <span style={{ fg: r.cached ? muted() : ink(r.tone) }}>{r.percentText}</span>,
      ]
    }

    function accountActions(provider:string) {
      const rows: any[] = listOf(provider)?.rows || []
      const actions: any[] = [
        { bind: "ctrl+r", title: tr("重新查询", "Refresh"), selection: "none", onTrigger: () => void reload(provider) },
      ]
      if (supportsSignIn()) {
        actions.push({bind:"ctrl+a", title:tr("添加账号", "Add account"), selection:"none", onTrigger:()=>void signIn(provider)})
        if (rows.some(r => r.canRelogin)) actions.push({bind:"ctrl+l", title:tr("重新登录", "Sign in again"), onTrigger:(id:string)=>{
          const row = rowOf(provider,id)
          if (row?.canRelogin) void signIn(provider,row)
        }})
      }
      if (rows.some(canPause)) actions.push({ bind: "ctrl+t", title: tr("暂停/恢复", "Pause or resume"), onTrigger: (id: string) => void editRow(provider, id) })
      if (rows.some(canRename)) actions.push({ bind: "ctrl+e", title: tr("改名", "Rename"), onTrigger: (id: string) => void editRow(provider, id, "rename") })
      if (rows.some(r=>r.canEditGMID)) actions.push({bind:'ctrl+g',title:tr('修改 GMID','Edit GMID'),onTrigger:(id:string)=>void editRow(provider,id,'gmid')})
      if (rows.some(r=>r.canRemove)) actions.push({bind:"ctrl+d",title:tr("删除","Remove"),onTrigger:(id:string)=>void remove(provider,id)})
      return actions
    }

    function present(provider: string, focus?:string) {
      const list = listOf(provider)
      if (!list) return
      if (list.error && !list.rows?.length) { toast(translated(list, "error"), "error"); return }
      const shown = ++picker
      const picked = ctx.ui.dialog.select<string>({
        title: tr(`${providerTitle(provider)} 账号`, `${providerTitle(provider)} accounts`),
        placeholder: tr("剩余额度从多到少 · 搜索账号 · 回车或点击切换", "Highest remaining quota first · Search · Enter or click to switch"),
        current: focus || list.rows.find((r:any) => r.active)?.id,
        get options() {
          const rows: any[] = listOf(provider)?.rows || []
          return rows.map(r => ({
            title: r.name,
            value: r.id,
            description: [r.active && tr('使用中','Active'),r.secondaryLabel,typeof r.available==='boolean'?(r.available?tr('已收录','Available'):tr('接收登录中','Receiving sign-in')):''].filter(Boolean).join(' · '),
            searchText: r.secondaryLabel,
            footer: footer(provider, r.id),
            searchFooter: footer(provider, r.id),
          })) as any
        },
        get actions() { return accountActions(provider) },
      })
      ctx.ui.dialog.set({ size: "large" })
      void picked.then((id) => {
        if (picker !== shown || disposed) return
        picker++
        if (id !== undefined) void select(provider, id)
      })
    }

    async function showAccounts(provider: string) {
      try {
        const list: any = await quota.accounts({ provider })
        if (snapshot()?.boot && list.boot && list.boot !== snapshot().boot) return
        if (list.ok === false) { toast(translated(list, "error") || tr("无法查询", "Could not load accounts"), "error"); return }
        acceptList(list)
        present(provider)
      } catch {
        toast(tr("读不了账号列表", "Could not load accounts"), "error")
      }
    }

    async function reload(provider: string) {
      try {
        const list: any = await quota.accounts({ provider, force: true })
        if (list.ok === false || list.error) toast(translated(list, "error") || tr("无法查询", "Could not load accounts"), "error")
        if (list.ok !== false) acceptList(list)
      } catch { toast(tr("额度服务未就绪", "Quota service unavailable"), "error") }
    }

    async function select(provider: string, id: string) {
      const row = rowOf(provider, id)
      if(row?.available===false){
        toast(tr('正在接收完整登录，完成后才可以选用。','The complete sign-in is still being received. Wait before selecting it.'),'info')
        return present(provider,id)
      }
      if (row?.canRelogin && row.needsSignIn) return signIn(provider, row)
      if (!row || row.active) return
      if (row.state === "paused") { toast(tr(`${row.name} 已暂停查询，先在列表里按 ctrl+t 恢复`, `Checks paused for ${row.name}. Press Ctrl+T to resume.`), "warning"); return }
      toast(tr(`正在切换到 ${row.name}`, `Switching to ${row.name}`))
      let result: any
      try { result = await quota.select({ provider, id }) } catch { result = { ok: false } }
      if (!result.ok) { toast(translated(result, "error") || tr("切换失败", "Could not switch accounts"), "error", tr("没有切换", "Account unchanged")); return }
      const notes: string[] = []
      if (result.unread) notes.push(tr("它的额度还没读到", "Quota is still loading."))
      const note=login.scopeNote(provider, result.shared === false ? {scope:'local'} : result, tr)
      if(note)notes.push(note)
      toast(notes.join(tr("，", " ")), "success", result.changed
        ? tr(`已切换到 ${result.name}`, `Switched to ${result.name}`)
        : tr(`已经在用 ${result.name}`, `Already using ${result.name}`))
    }

    async function editRow(provider: string, id: string, action?: "rename" | 'gmid') {
      const row = rowOf(provider, id)
      if (!row) return
      if (action === "rename" ? !canRename(row) : action==='gmid' ? !row.canEditGMID : !canPause(row)) {
        toast(tr('这项账号操作暂不可用。','This account action is unavailable.'), "warning")
        return
      }
      const kind = action ?? (row.paused ? "resume" : "pause")
      let name: string | undefined
      if (kind === "rename" || kind==='gmid') {
        const current=kind==='gmid'?row.secondaryLabel||'':row.name
        const entered = await ctx.ui.dialog.prompt({ title: kind==='gmid'?tr('修改 GMID','Edit GMID'):tr("改名", "Rename"),
          description: [row.name, row.secondaryLabel].filter(Boolean).join(" · "), value:current })
        if(entered==null){void showAccounts(provider);return}
        name=entered.trim()
        if ((!name && kind==='rename') || name === current) { void showAccounts(provider); return }
        // Saving can wait for a configuration sync before the list comes back.
        toast(tr("正在保存……", "Saving…"))
      }
      let result: any
      try { result = await quota.edit({ provider, id, action: kind, name }) } catch { result = { ok: false } }
      if (result.ok) toast([kind==='gmid' ? tr(`已更新 ${row.name} 的 GMID`, `GMID updated for ${row.name}`) : kind === "rename"
        ? tr(`已改名为 ${result.name}`, `Renamed to ${result.name}`)
        : result.paused
          ? tr(`${result.name} 已暂停查询`, `Checks paused for ${result.name}`)
          : tr(`${result.name} 已恢复查询`, `Checks resumed for ${result.name}`),login.scopeNote(provider,result,tr)].filter(Boolean).join('\n'), "success")
      else toast(translated(result, "error") || tr("修改失败", "Could not update account"), "error", tr("没有修改", "No changes made"))
      if (result.ok && result.list)acceptList(result.list)
      if (kind === "rename" || kind==='gmid') void showAccounts(provider)
    }

    // ── Sidebar section ─────────────────────────────────────────────
    function Bar(props: { percent: number; tone: string }) {
      const filled = () => Math.max(0, Math.min(BAR_WIDTH, Math.round(props.percent / 100 * BAR_WIDTH)))
      return (
        <text wrapMode="none">
          <span style={{ fg: ink(props.tone) }}>{"━".repeat(filled())}</span>
          <span style={{ fg: muted() }}>{"─".repeat(BAR_WIDTH - filled())}</span>
        </text>
      )
    }

    function Meter(props: { meter: any }) {
      const m = () => props.meter
      return (
        <box>
          <box flexDirection="row" gap={1}>
            <text fg={base()} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}><b>{m().terminalTitle || m().title}</b></text>
            <text fg={ink(m().tone)} wrapMode="none" flexShrink={0}>{m().percentText}</text>
          </box>
          <Bar percent={m().percent} tone={m().tone} />
          <Show when={m().amount}><text fg={muted()} wrapMode="none" truncate>{m().amount}</text></Show>
        </box>
      )
    }

    function Card(props: { card: any }) {
      const c = () => props.card
      return (
        // Release, not press, like OpenCode's own sidebar rows: a dialog opened on
        // press would take the release itself, and a release on a row selects it.
        <box onMouseUp={() => { if (c().accounts) void showAccounts(c().key) }}>
          <Show
            when={c().status === "ready"}
            fallback={
              <>
                <text fg={base()} wrapMode="none" truncate><b>{c().title}</b></text>
                <text fg={c().status === "error" ? ink("danger") : muted()} wrapMode="none" truncate>{c().message}</text>
              </>
            }
          >
            <Index each={c().meters}>{(m) => <Meter meter={m()} />}</Index>
          </Show>
          <Show when={showNames() && c().name}><text fg={muted()} wrapMode="none" truncate>{c().name}</text></Show>
          <Show when={c().expiry}>
            <text fg={c().expiry.warn ? ink("warning") : muted()} wrapMode="none" truncate>{c().expiry.text}</text>
          </Show>
          <Show when={c().stale}><text fg={ink("warning")} wrapMode="none" truncate>{c().stale}</text></Show>
          <Show when={c().warning}><text fg={ink("warning")} wrapMode="none" truncate>{c().warning}</text></Show>
        </box>
      )
    }

    function Section() {
      const providers = () => (view()?.status === "ready" ? view().providers : [])
      return (
        <box gap={1}>
          <box
            flexDirection="row"
            gap={1}
            onMouseDown={() => {
              void updateSettings((draft: any) => { draft.open = draft.open === false })
                .catch((error: unknown) => console.error("quota-sidebar: could not save open state", error))
            }}
          >
            <text fg={base()}>{open() ? "▼" : "▶"}</text>
            <text fg={base()} wrapMode="none" truncate>
              <b>{tr("额度", "Quota left")}</b>
              <Show
                when={view() && !failed()}
                fallback={<span style={{ fg: failed() ? ink("warning") : muted() }}>{` · ${failed() ? tr("离线", "Offline") : tr("读取中", "Loading…")}`}</span>}
              >
                <Show
                  when={open()}
                  fallback={<For each={view().summary}>{(p: any) => <span style={{ fg: ink(p.tone) }}>{p.text}</span>}</For>}
                >
                  <span style={{ fg: muted() }}>{` · ${view().clock.slice(-5)}${view().refreshing ? tr(" · 刷新中", " · Refreshing") : ""}`}</span>
                </Show>
              </Show>
            </text>
          </box>
          <Show when={open()}>
            <Show when={failed()}>
              <text fg={ink("warning")}>{tr("服务未就绪", "Quota service unavailable")}</text>
            </Show>
            <Show when={!failed() && view()?.status === "error"}>
              <text fg={ink("danger")} wrapMode="none" truncate>{view().error}</text>
            </Show>
            <Show when={!failed() && view()?.status === "empty"}>
              <text fg={muted()}>{view().message}</text>
            </Show>
            <Show when={!failed() && (!view() || view().status === "loading")}>
              <text fg={muted()}>{tr("读取中", "Loading…")}</text>
            </Show>
            <Index each={providers()}>{(card) => <Card card={card()} />}</Index>
          </Show>
        </box>
      )
    }

    const disposeSlot = ctx.ui.slot({ append: "sidebar.content", render: () => <Section /> })

    // Match the built-in Plugins command. The base keymap is unreachable
    // while the prompt's slash completion or command palette owns input.
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "quota-sidebar.language",
        title: tr("切换额度面板语言", "Change quota language"),
        group: tr("额度", "Quota"),
        palette: true,
        slash: { name: "quota-language", arguments: true },
        run: (input?: string) => {
          const requested = typeof input === "string" ? input.trim().toLowerCase() : ""
          const next = requested || (settings.language === "en" ? "zh" : settings.language === "zh" ? "auto" : "en")
          if (!["en", "zh", "auto"].includes(next)) {
            toast("/quota-language en | zh | auto", "warning")
            return
          }
          void updateSettings((draft: any) => { draft.language = next })
            .then(() => toast(next === "auto" ? tr("额度面板跟随系统语言", "Quota language set to automatic")
              : tr("额度面板语言已切换为中文", "Quota language set to English"), "success"))
            .catch(() => toast(tr("无法保存语言设置", "Could not save language"), "error"))
        },
      }, {
        id: "quota-sidebar.refresh",
        title: tr("刷新额度", "Refresh quota"),
        group: tr("额度", "Quota"),
        palette: true,
        slash: { name: "quota" },
        run: () => { void loadView("refresh") },
      }, {
        id: "quota-sidebar.copilot",
        title: tr("Copilot 账号与额度", "Copilot accounts and quota"),
        group: tr("额度", "Quota"),
        palette: true,
        slash: { name: "quota-copilot" },
        run: () => { void showAccounts("copilot") },
      }, {
        id: "quota-sidebar.cursor",
        title: tr("Grok Build 账号与额度", "Grok Build accounts and quota"),
        group: tr("额度", "Quota"),
        palette: true,
        slash: { name: "quota-cursor" },
        run: () => { void showAccounts("cursor") },
      }, {
        id: "quota-sidebar.openai",
        title: tr("ChatGPT 账号与额度", "ChatGPT accounts and quota"),
        group: tr("额度", "Quota"),
        palette: true,
        slash: { name: "quota-openai" },
        run: () => { void showAccounts("openai") },
      }, {
        id: "quota-sidebar.names",
        title: showNames() ? tr("隐藏额度账号名", "Hide account names") : tr("显示额度账号名", "Show account names"),
        group: tr("额度", "Quota"),
        palette: true,
        slash: { name: "quota-names" },
        run: () => {
          void updateSettings((draft: any) => { draft.showNames = draft.showNames !== true })
            .catch((error: unknown) => console.error("quota-sidebar: could not save name setting", error))
        },
      }],
    }))

    return () => {
      disposed = true
      picker++
      stopSignIn()
      local.dispose()
      clearTimeout(deadline)
      clearInterval(keepalive)
      stopView()
      stopLists()
      disposeSlot()
    }
  },
})
