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
    const [listVersion, setListVersion] = createSignal(0)
    const invalidate = () => setListVersion(n => n + 1)
    const listOf = (provider: string) => {
      listVersion()
      const raw = stream.getList(provider)
      return raw?.[locale()] || raw
    }
    const quota = ctx.client.rpc(QUOTA_RPC)
    const location = ctx.location ? { directory: ctx.location.directory } : undefined
    let disposed = false, picker = 0, opening = 0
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

    const stream = clock.channel({
      read: (method: "view" | "refresh") => quota[method]({}, { location }),
      view(next: any, restart: boolean) {
        if (restart) { picker++; invalidate() }
        setFailed(false)
        setView(next)
        local.watch(next)
      },
      list: invalidate,
      offline: () => setFailed(true),
    })
    const { acceptView, acceptList, loadView } = stream
    const payload = (event: any) => stream.eventData(event, location?.directory, (run: () => Promise<void>) => void run())
    const stopView = quota.events.on("updated", (event: any) => acceptView(payload(event)))
    const stopLists = quota.events.on("accounts", (event: any) => acceptList(payload(event)))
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
      const server=ctx.client
      const shown = picker
      const current=()=>!disposed && shown===picker && ctx.client===server
      try {
        const result=await operations.remove({provider,row,tr,current,update:acceptList,
          confirm:(title:string,message:string,confirm:string)=>ctx.ui.dialog.confirm({title,message,label:{confirm,cancel:tr("取消","Cancel")}}),
          call:(input:any)=>quota.remove(input, { location }),
          connections:async (integrationID:string)=>(await server.integration.get({integrationID,location})).data,
          disconnect:(credentialID:string)=>server.credential.remove({credentialID,location}),
          reload:async ()=>{ const list=await quota.accounts({provider}, { location }); if (current()) acceptList(list) },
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
        <span style={{ fg: ink(r.tone) }}>{r.percentText}</span>,
      ]
    }

    function accountActions(provider:string) {
      const rows: any[] = listOf(provider)?.rows || []
      const actions: any[] = [
        { bind: "ctrl+r", title: tr("重新查询", "Refresh"), selection: "none", onTrigger: () => void loadList(provider, true) },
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
        placeholder: tr("按剩余百分比降序 · 搜索账号 · 回车或点击切换", "Highest remaining percentage first · Search · Enter or click to switch"),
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
        if (id !== undefined) void select(provider, id)
      })
    }

    const loadList = (provider: string, force = false) => stream.loadList(provider, async () => {
      const next = await quota.accounts({ provider, ...(force ? { force } : {}) }, { location })
      if (force && next.ok !== false && next.error) toast(translated(next, "error"), "error")
      return next
    }, (error: any) => toast(translated(error, "error") || tr("读不了账号列表", "Could not load accounts"), "error"))

    async function showAccounts(provider: string) {
      const requested = ++opening
      picker++
      if (await loadList(provider) && requested === opening && !disposed) present(provider)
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
      const shown = picker
      toast(tr(`正在切换到 ${row.name}`, `Switching to ${row.name}`))
      let result: any
      try { result = await quota.select({ provider, id }, { location }) } catch { result = { ok: false } }
      if (disposed || shown !== picker) return
      if (!result.ok) { toast(translated(result, "error") || tr("切换失败", "Could not switch accounts"), "error", tr("没有切换", "Account unchanged")); return }
      const [title, message] = login.selectionNotice(provider, result, tr)
      toast(message, "success", title)
    }

    async function editRow(provider: string, id: string, action?: "rename" | 'gmid') {
      const row = rowOf(provider, id)
      if (!row) return
      if (action === "rename" ? !canRename(row) : action==='gmid' ? !row.canEditGMID : !canPause(row)) {
        toast(tr('这项账号操作暂不可用。','This account action is unavailable.'), "warning")
        return
      }
      const shown = picker, server = ctx.client
      const kind = action ?? (row.paused ? "resume" : "pause")
      let name: string | undefined
      if (kind === "rename" || kind==='gmid') {
        name = await operations.editName(row, kind, tr, (spec: any) => ctx.ui.dialog.prompt(spec))
        if (disposed || shown !== picker || server !== ctx.client) return
        if (name == null) return showAccounts(provider)
        toast(tr("正在保存……", "Saving…"))
      }
      let result: any
      try { result = await quota.edit({ provider, id, action: kind, name }, { location }) } catch { result = { ok: false } }
      if (disposed || shown !== picker || server !== ctx.client) return
      if (result.ok) toast(login.editNotice(provider, kind, row, result, tr).filter(Boolean).join("\n"), "success")
      else toast(translated(result, "error") || tr("修改失败", "Could not update account"), "error", tr("没有修改", "No changes made"))
      const updated = result.ok && result.list?.provider === provider && acceptList(result.list)
      if (kind === "rename" || kind === "gmid") updated ? present(provider) : void showAccounts(provider)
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
    ctx.keymap.layer(() => {
      const spec = operations.commands(tr, {
        show: (provider: string) => { void showAccounts(provider) },
        refresh: () => { void loadView("refresh") },
        namesTitle: showNames() ? tr("隐藏额度账号名", "Hide account names") : tr("显示额度账号名", "Show account names"),
        names() {
          void updateSettings((draft: any) => { draft.showNames = draft.showNames !== true })
            .catch((error: unknown) => console.error("quota-sidebar: could not save name setting", error))
        },
        language(input?: string) {
          const next = operations.nextLanguage(input, settings.language)
          if (!next) return toast("/quota-language en | zh | auto", "warning")
          void updateSettings((draft: any) => { draft.language = next })
            .then(() => toast(next === "auto" ? tr("额度面板跟随系统语言", "Quota language set to automatic")
              : tr("额度面板语言已切换为中文", "Quota language set to English"), "success"))
            .catch(() => toast(tr("无法保存语言设置", "Could not save language"), "error"))
        },
      })
      return { mode: "global", commands: [spec.language, ...spec.primary].map(cmd =>
        ({ ...cmd, id: "quota-sidebar." + cmd.id, palette: true })) }
    })

    return () => {
      disposed = true
      stream.dispose()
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
