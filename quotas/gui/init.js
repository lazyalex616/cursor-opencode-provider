// Desktop part: the quota section in the left sidebar and the account dialog.
// It draws what the quota-sidebar server part publishes over the `quota` RPC and
// never reads quota or credentials itself.
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const style = require("./style")
const accounts = require("./accounts")
const actions = require("./actions")
const login = require("./signin")
const { snapshots } = require("./snapshot")

// Clients call `view` this often so the server knows someone is watching.
const KEEPALIVE_S = 120
const CHANGE_TIMEOUT_S = 60
const SIGN_IN = login.methods

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Store = ctx.GetService("Store")
  const Dialog = ctx.GetService("Dialog")
  const Menu = ctx.GetService("Menu")
  const Toast = ctx.GetService("Toast")
  const System = ctx.GetService("System")
  const changed = ctx.CreateSignal()
  const clock = snapshots(() => System.Now(), (ms, fn) => task.delay(ms / 1000, fn), () => changed.Fire())
  const open = Store.Value("open", true)
  const names = Store.Value("show-names", false)
  const App = ctx.GetService("App")
  const language = Store.Value("language", "auto")
  const locale = () => {
    const mode = language.Get()
    if (mode === "zh" || mode === "en") return mode
    return /^(?:zh|zht)(?:[-_.]|$)/i.test(App?.Locale?.() || "") ? "zh" : "en"
  }
  const tr = (zh, en) => locale() === "zh" ? zh : en
  const translated = (data, field) =>
    data && (data[field + tr("Zh", "En")] || data[field]) || ""
  let rawView = null
  let failed = false
  const lists = {}
  // Providers whose last list request failed. The rows already shown stay.
  const unread = new Set()
  // Row ID → { name } while its change is being saved.
  const saving = new Map()
  let dialogProvider = null
  let signIn = null
  const localizedList = provider => {
    const raw = lists[provider] || { provider, rows: [], loading: !unread.has(provider), version: 0 }
    const current = raw[locale()] || raw
    return {
      ...current,
      error: translated(current, "error") || (unread.has(provider) ? tr("读不了账号列表", "Could not load accounts") : ""),
      notice: translated(current, "notice"),
      saving: (current.rows || []).some(row => saving.has(row.id)),
      rows: (current.rows || []).map(row => ({ ...row, ...row[locale()], ...saving.get(row.id) })),
    }
  }

  function stopSignIn() {
    const old = signIn
    signIn = null
    if (old) task.spawn(() => login.cancel(old))
  }
  ctx.Disposing?.Connect(() => { clock.dispose(); stopSignIn() })

  // A host can title the Cursor card differently. Use the name on the card.
  const nameOf = provider => SIGN_IN[provider].name ||
    (rawView?.[locale()] || rawView)?.providers?.find(c => c.key === provider)?.title || "Grok Build"
  const addLabel = provider => tr(`添加 ${nameOf(provider)} 账号`, `Add ${nameOf(provider)} account`)

  // The RPC answer wraps the method output; events carry it as their data.
  const unwrap = (value) => value && typeof value === "object" && "output" in value ? value.output : value
  const payload = (event) => {
    const data = event && event.data
    return data && data.boot ? data : data && data.data
  }
  // A restarted service starts its sequence again; a late answer must not undo a newer push.
  const acceptView = (next) => {
    if (!next || typeof next !== "object" || !next.boot) return
    if (rawView && rawView.boot === next.boot && next.seq < rawView.seq) return
    if (rawView && rawView.boot !== next.boot) {
      for (const key of Object.keys(lists)) delete lists[key]
      // A quota hub reload need not invalidate the host's OAuth attempt.
      if (!signIn?.server || signIn.server !== Servers.Current()) {
        stopSignIn()
        // Row handles belong to one service run. Ask the new one for the open list.
        const provider = dialogProvider
        if (provider && Dialog.IsOpen("accounts")) task.spawn(() => loadList(provider))
      }
    }
    rawView = next
    clock.watch(next)
    failed = false
    changed.Fire()
  }
  const acceptList = (next) => {
    if (!next || !next.provider || !next.boot) return
    if (rawView && next.boot !== rawView.boot) return
    const old = lists[next.provider]
    if (old && old.boot === next.boot && next.version < old.version) return
    lists[next.provider] = next
    unread.delete(next.provider)
    changed.Fire()
  }
  // A change can wait for a configuration sync, longer than an ordinary read.
  const call = async (method, input = {}, options) => {
    const res = await Server.RpcAsync("quota", method, input, options)
    if (!res.ok) throw new Error(res.error || tr("额度服务未就绪", "Quota service unavailable"))
    return unwrap(res.json) || {}
  }
  const loadView = async (method = "view") => {
    const before = rawView
    try {
      const next = await call(method)
      if (before !== rawView && rawView.boot !== next.boot) return
      acceptView(next)
    } catch {
      if (before !== rawView) return
      failed = true
      changed.Fire()
    }
  }
  const loadList = async (provider, force = false) => {
    try {
      const list = await call("accounts", { provider, force })
      if (list.ok === false) throw new Error()
      acceptList(list)
    } catch {
      unread.add(provider)
      changed.Fire()
    }
  }

  Server.OnEvent("rpc.quota.updated").Connect((event) => acceptView(payload(event)))
  Server.OnEvent("rpc.quota.accounts").Connect((event) => acceptList(payload(event)))
  Server.Connected.Connect((up) => {
    if (!up) return
    task.spawn(async()=>{
      await loadView()
      if(dialogProvider && !signIn && Dialog.IsOpen('accounts')) await loadList(dialogProvider)
    })
  })
  task.spawn(() => loadView())
  const keepalive = () => {
    task.delay(KEEPALIVE_S, () => {
      task.spawn(() => loadView())
      keepalive()
    })
  }
  keepalive()

  function openDialog(provider) {
    if (dialogProvider !== provider || !Dialog.IsOpen("accounts")) Dialog.Open("accounts", { provider })
    dialogProvider = provider
    changed.Fire()
  }

  // Show the last known rows at once; the server checks every handle again on use.
  function showAccounts(provider) {
    stopSignIn()
    unread.delete(provider)
    openDialog(provider)
    task.spawn(() => loadList(provider))
  }

  // The user may have closed this dialog or opened the other provider meanwhile.
  function closeAccounts(provider) {
    if (dialogProvider !== provider || !Dialog.IsOpen("accounts")) return
    dialogProvider = null
    Dialog.Close()
  }

  function liveSignIn() {
    return signIn?.url && System.Now() < signIn.expires && Servers.Current() === signIn.server
      ? signIn : null
  }

  function openPage() {
    const flow = liveSignIn()
    if (!flow) return
    try { System.OpenExternal(flow.url) }
    catch { Toast.Error(tr("打开网页失败，请在登录框里重试。", "Could not open the page. Retry in the sign-in dialog.")) }
  }

  function copySignIn() {
    const flow = liveSignIn()
    if (!flow) return
    System.CopyText(flow.code || flow.url)
    Toast.Success(flow.code ? tr("已复制验证码", "Code copied") : tr("已复制登录链接", "Link copied"))
  }

  async function addAccount(provider, target) {
    if ((signIn && !signIn.error) || lists[provider]?.busy || saving.size || rawView?.accountSignIn === false) return
    if (target && (!target.canRelogin || !rawView?.accountSignIn)) return
    const method = SIGN_IN[provider]
    const server = Servers.Current()
    if (!server || !Server.IsLive() || !Server.CanWrite()) {
      Toast.Error(tr("当前 OpenCode 服务无法添加账号", "Cannot add accounts on this OpenCode server"))
      return
    }
    const scope = { server, directory: ctx.GetService("Composer").Directory() || undefined, timeout: 30 }
    const route = `/api/integration/${method.integrationID}/connect/oauth`
    const flow = { provider, server, target }
    signIn = flow
    openDialog(provider)
    const outcome = await login.run(flow, {
      now: () => System.Now(), wait: () => task.wait(1),
      current: () => signIn === flow,
      ready: () => Servers.Current() === server && Server.IsLive() && Server.CanWrite(),
      request: (verb, id, body) => Server.RequestAsync(verb, id ? `${route}/${id}` : route, body, scope),
      associate: rawView?.accountSignIn ? input => call("signIn", { provider, ...input }, { ...scope, timeout: CHANGE_TIMEOUT_S }) : null,
      changed(stage) {
        changed.Fire()
        if (stage === 'link' && flow.url && !flow.renewed) openPage()
      },
    })
    if (signIn !== flow) return
    if (Servers.Current() !== server || !outcome.ok) {
      const error = Servers.Current() !== server ? "status" : outcome.error
      const detail = outcome.result && { code:outcome.result.code, actual:outcome.result.actual,
        error:outcome.result.error, errorEn:outcome.result.errorEn }
      signIn = { provider, target, error, detail, server }
      changed.Fire()
      if (error === 'confirmation') Toast.Error(tr('无法确认这次登录', 'Could not confirm this sign-in'),
        login.issue({error,result:detail},tr,translated(detail,'error')))
      return
    }
    showAccounts(provider)
    const title = outcome.result?.reused ? tr(`已关联当前登录：${target.name}`, `Active sign-in linked to ${target.name}`)
      : target ? tr(`已重新登录 ${target.name}`, `Signed in again: ${target.name}`)
      : tr(`${nameOf(provider)} 已连接`, `${nameOf(provider)} connected`)
    const note = login.scopeNote(provider, outcome.result, tr)
    if (outcome.result?.shared === false) Toast.Error(title,note)
    else if (note) Toast.Success(title, note)
    else Toast.Success(title)
  }

  async function select(row) {
    const provider = dialogProvider
    if(row.available===false)return Toast.Error(tr('登录信息尚未接收完成','Sign-in is still being received'),
      tr('账号资料已到达，完整登录接收后才可以选用。','Account details arrived. Wait for the complete sign-in before selecting it.'))
    if (row.canRelogin && row.needsSignIn) return addAccount(provider, row)
    if (row.active) { closeAccounts(provider); return }
    if (row.state === "paused") { Toast.Error(tr(`${row.name} 已暂停查询`, `Checks paused for ${row.name}`), tr("先右键恢复查询再切换", "Right-click the account and resume checks first.")); return }
    const progress = Toast.Show({ title: tr(`正在切换到 ${row.name}`, `Switching to ${row.name}`), variant: "loading", persistent: true })
    let result
    try { result = await call("select", { provider, id: row.id }, { timeout: CHANGE_TIMEOUT_S }) }
    catch { result = { ok: false } }
    progress.Dismiss()
    if (!result.ok) { Toast.Error(tr("没有切换", "Account unchanged"), translated(result, "error") || tr("切换失败", "Could not switch accounts")); return }
    const notes = []
    if (result.unread) notes.push(tr("它的额度还没读到", "Quota is still loading."))
    const note = login.scopeNote(provider, result.shared === false ? {scope:"local"} : result, tr)
    if (note) notes.push(note)
    Toast.Success(result.changed
      ? tr(`已切换到 ${result.name}`, `Switched to ${result.name}`)
      : tr(`已经在用 ${result.name}`, `Already using ${result.name}`), notes.join(tr("，", " ")))
    closeAccounts(provider)
  }

  async function remove(provider,row,position) {
    const server = Servers.Current(), boot = rawView?.boot
    const current = () => Servers.Current() === server && Server.CanWrite() && Server.IsLive() && rawView?.boot === boot
    if (!current() || signIn || saving.size || dialogProvider !== provider) return
    const options = { server, directory: ctx.GetService("Composer").Directory() || undefined, timeout: 30 }
    saving.set(row.id,{})
    try {
      const result = await actions.remove({provider,row,tr,current,update:acceptList,
        confirm:(title,body,confirmLabel)=>Dialog.ConfirmAsync({title,body,confirmLabel,cancelLabel:tr("取消","Cancel"),destructive:true}),
        call:input=>call("remove",input,{server,timeout:CHANGE_TIMEOUT_S}),
        connections:async integrationID => {
          const response = await Server.RequestAsync("GET", "/api/integration/" + integrationID, undefined, options)
          return response.ok && response.json?.data
        },
        disconnect:async id => {
          const response = await Server.RequestAsync("DELETE", "/api/credential/" + id, undefined, options)
          if (!response.ok) throw Error()
        },
        reload:() => loadList(provider),
      })
      if (!current()) return
      if (result.error) Toast.Error(result.error)
      if (result.ok) Toast.Success(result.scope === "local"
        ? tr(`已从当前服务移除 ${row.name}`, `Removed ${row.name} from this server`)
        : tr(`已提交从所有电脑删除 ${row.name}`,`Removal of ${row.name} submitted for all devices`))
    } catch { Toast.Error(actions.removalError("UNAVAILABLE",tr)) }
    finally {
      saving.delete(row.id)
      if (current() && (!dialogProvider || dialogProvider === provider)) openDialog(provider)
      changed.Fire()
    }
  }

  async function edit(row, action) {
    const provider = dialogProvider
    if (saving.has(row.id)) return
    let name
    if (action === "rename" || action === 'gmid') {
      const current = action === 'gmid' ? row.secondaryLabel || '' : row.name
      const entered = await Dialog.PromptAsync({ title: action === 'gmid' ? tr('修改 GMID','Edit GMID') : tr("改名", "Rename"),
        body: [row.name, row.secondaryLabel].filter(Boolean).join(" · "), initial:current, confirmLabel: tr("保存", "Save") })
      // The prompt can replace this plugin's dialog. Put the same list back before
      // saving, so the row never leaves the screen while the server works.
      openDialog(provider)
      if (entered == null) return
      name = entered.trim()
      if ((!name && action === 'rename') || name === current) return
    }
    saving.set(row.id, action === 'rename' ? {name} : action === 'gmid' ? {secondaryLabel:name} : {})
    changed.Fire()
    let result
    try { result = await call("edit", { provider, id: row.id, action, name }, { timeout: CHANGE_TIMEOUT_S }) }
    catch { result = { ok: false } }
    // Show the confirmed list before dropping the pending name, also after a failure.
    if (result.ok && result.list) acceptList(result.list)
    else await loadList(provider)
    saving.delete(row.id)
    changed.Fire()
    if (result.ok) {
      Toast.Success(action === 'gmid' ? tr(`已更新 ${row.name} 的 GMID`, `GMID updated for ${row.name}`) : action === "rename"
        ? tr(`已改名为 ${result.name}`, `Renamed to ${result.name}`)
        : result.paused
          ? tr(`${result.name} 已暂停查询`, `Checks paused for ${result.name}`)
          : tr(`${result.name} 已恢复查询`, `Checks resumed for ${result.name}`), login.scopeNote(provider,result,tr))
    } else Toast.Error(tr("没有修改", "No changes made"), translated(result, "error") || tr("修改失败", "Could not update account"))
  }

  ctx.AddDialog({
    id: "accounts",
    title: "Copilot / Grok Build / ChatGPT",
    size: "normal",
    layer: "standard",
    radius: 12,
    hideScrollbar: true,
    render: (_, props) => {
      const provider = (props.data && props.data.provider) || dialogProvider
      changed.Version()
      const list = localizedList(provider)
      return accounts.render(list, {
        tr,
        signIn,
        nameOf,
        addLabel,
        addAccount: SIGN_IN[provider] && rawView?.accountSignIn !== false && (() => addAccount(provider, signIn?.target)),
        backToAccounts: () => showAccounts(provider),
        signInDetail: signIn?.error && login.issue({error:signIn.error,result:signIn.detail},tr,translated(signIn.detail,'error')),
        relogin: rawView?.accountSignIn && (row => addAccount(provider, row)),
        remove: (row,position) => remove(provider,row,position),
        openPage,
        copySignIn,
        now: () => System.Now(),
        busy: list.busy || list.saving,
        Menu,
        select,
        edit,
        refresh: () => task.spawn(() => loadList(provider, true)),
      })
    },
    onDismiss: () => { stopSignIn(); dialogProvider = null; changed.Fire() },
  })

  // Desktop command labels are strings. Re-register only on a language change.
  let commands = []
  let commandLocale
  function registerCommands() {
    if (commandLocale === locale()) return
    commandLocale = locale()
    for (const cmd of commands) cmd?.Withdraw()
    const group = tr("额度", "Quota")
    const command = (id, title, name, run) => ctx.AddCommand({ id, title, group, slash: { name }, run })
    commands = [
      command("refresh", tr("刷新额度", "Refresh quota"), "quota", () => task.spawn(() => loadView("refresh"))),
      command("copilot", tr("Copilot 账号与额度", "Copilot accounts and quota"), "quota-copilot", () => showAccounts("copilot")),
      command("cursor", tr("Grok Build 账号与额度", "Grok Build accounts and quota"), "quota-cursor", () => showAccounts("cursor")),
      command("openai", tr("ChatGPT 账号与额度", "ChatGPT accounts and quota"), "quota-openai", () => showAccounts("openai")),
      command("names", tr("显示或隐藏额度账号名", "Toggle account names"), "quota-names", () => names.Set(!names.Get())),
      ctx.AddCommand({
        id: "language",
        title: tr("切换额度面板语言", "Change quota language"),
        group,
        slash: { name: "quota-language", arguments: true },
        run: input => {
          const current = language.Get()
          const requested = typeof input === "string" ? input.trim().toLowerCase() : ""
          const next = requested || (current === "en" ? "zh" : current === "zh" ? "auto" : "en")
          if (!["auto", "zh", "en"].includes(next)) {
            Toast.Error(tr("请选择语言", "Choose a language"), "/quota-language en | zh | auto")
            return
          }
          language.Set(next)
          updateLanguage()
          Toast.Success(next === "auto" ? tr("额度面板跟随系统语言", "Quota language set to automatic")
            : tr("额度面板语言已切换为中文", "Quota language set to English"))
        },
      }),
    ]
  }
  function updateLanguage() {
    registerCommands()
    changed.Fire()
  }
  language.Changed?.Connect(updateLanguage)
  App?.LocaleChanged?.Connect(updateLanguage)
  registerCommands()

  const meter = (m, compact) => ui.col({ w: "full", gap: 5 }, [
    ui.row({ w: "full", gap: 6, align: "center" }, [
      ui.text(m.label, compact ? style.LINE : style.TITLE, { grow: 1, shrink: true, minW: 0 }),
      ui.text(m.percentText, style.FIGURE, { color: style.ink(m.tone) }),
    ]),
    style.track(m.percent, m.tone),
    ui.row({ w: "full", gap: 6 }, [
      ui.text(m.amount || m.resetHint, style.FAINT, { grow: 1, shrink: true, minW: 0 }),
      m.amount && m.resetHint ? ui.text(m.resetHint, style.FAINT) : null,
    ].filter(Boolean)),
  ])

  function card(c, showNames) {
    const key = `quota-card-${c.key}`
    const lines = []
    if (c.status === "ready" && c.meters.length === 1) {
      const m = c.meters[0]
      const label = m.label && m.label !== c.title ? `${c.title} · ${m.label}` : c.title
      lines.push(meter({ ...m, label }, false))
    } else {
      lines.push(ui.text(c.title, style.TITLE))
      if (c.status === "ready") lines.push(...c.meters.map((m) => meter(m, true)))
      else lines.push(ui.text(c.message, style.LINE, { color: c.status === "error" ? "status-danger" : "text-muted" }))
    }
    if (showNames && c.name) lines.push(ui.text(c.name, style.FAINT))
    if (c.stale) lines.push(ui.text(c.stale, style.FAINT, { color: "status-warning" }))
    if (c.warning) lines.push(ui.text(c.warning, style.FAINT, { color: "status-warning" }))
    else if (c.expiry && c.expiry.warn) lines.push(ui.text(c.expiry.text, style.FAINT, { color: "status-warning" }))
    const frame = { key, w: "full", px: 10, py: 9, gap: 6, radius: 8, fill: "surface-1" }
    if (!c.accounts) return ui.col(frame, lines)
    const picker = ui.col(frame, {
      key: `quota-${c.key}-list`,
      role: "button",
      label: tr(`${c.title} 账号`, `${c.title} accounts`),
      help: tr(`查看全部 ${c.title} 账号并切换`, `View and switch ${c.title} accounts`),
      hover: "surface-hover",
      press: "surface-press",
      hoverTransition: "instant",
      cursor: "pointer",
      onPress: () => showAccounts(c.key),
    }, lines)
    return ui.box({ key, w: "full" }, [picker])
  }

  function header(isOpen, view) {
    const tail = failed || !view
      ? ui.text(failed ? tr("离线", "Offline") : tr("读取中", "Loading…"), style.FAINT)
      : isOpen
        ? ui.text(view.clock.slice(-5), style.FAINT, { tabular: true })
        : ui.rich(view.summary.map((p) => ({ text: p.text, color: style.ink(p.tone) })), style.FAINT, { tabular: true })
    const refreshing = Boolean(view && view.refreshing && !failed)
    return ui.row({ key: "quota-header", w: "full", gap: 4, align: "center" }, [
      ui.row({
        key: "quota-toggle", grow: 1, shrink: true, minW: 0, gap: 6, py: 3, px: 4, radius: 6, align: "center",
        role: "button", label: isOpen ? tr("收起额度", "Collapse quota") : tr("展开额度", "Expand quota"),
        hover: "surface-hover", press: "surface-press", hoverTransition: "instant", cursor: "pointer",
        onPress: () => open.Set(!open.Get()),
      }, [
        ui.icon(isOpen ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }),
        ui.text(tr("额度", "Quota left"), style.TITLE),
        ui.box({ grow: 1, shrink: true, minW: 0 }, [tail]),
      ]),
      ui.row({
        key: "quota-refresh", pad: 4, radius: 6, role: "button", label: tr("刷新额度", "Refresh quota"), help: tr("刷新额度", "Refresh quota"),
        hover: "surface-hover", press: "surface-press", hoverTransition: "instant", cursor: "pointer",
        disabled: refreshing,
        onPress: () => task.spawn(() => loadView("refresh")),
      }, [ui.icon("refresh", { size: 13, color: "icon-weak", spin: refreshing })]),
    ])
  }

  ctx.AddSlot({
    id: "quota",
    at: "sidebar.section",
    render: () => {
      changed.Version()
      open.Version()
      names.Version()
      const isOpen = open.Get() !== false
      const showNames = names.Get() === true
      const view = clock.localized(rawView, locale())
      const body = [header(isOpen, view)]
      if (isOpen) {
        if (failed) body.push(ui.text(tr("额度服务未就绪", "Quota service unavailable"), style.LINE, { px: 4, color: "status-warning" }))
        else if (!view || view.status === "loading") body.push(ui.row({ px: 4, gap: 8, align: "center" }, [ui.loader({ size: 12 }), ui.text(tr("读取中", "Loading…"), style.LINE)]))
        else if (view.status === "error") body.push(ui.text(view.error, style.LINE, { px: 4, color: "status-danger" }))
        else if (view.status === "empty") body.push(ui.text(view.message, style.LINE, { px: 4 }))
        if (view?.status === "ready") body.push(...view.providers.map((c) => card(c, showNames)))
      }
      return ui.col({ key: "quota-section", w: "full", px: 8, py: 6, gap: 6 }, body)
    },
  })
})
