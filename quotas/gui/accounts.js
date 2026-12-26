// The account dialog: each OAuth login with its live quota, the one
// in use marked, and a click to switch. Pause, resume and rename sit in each row's menu.
const ui = require("@opencode/ui")
const style = require("./style")
const login = require("./signin")

// Keep the original Copilot row and its native menu button in every picker.
const ROW = Object.freeze({
  w: "full", minH: 52, px: 12, py: 8, gap: 12, radius: 8, align: "center",
  hover: "surface-hover", press: "surface-press", hoverTransition: "instant", cursor: "pointer",
})

function ageText(at, now, tr) {
  const minutes = Math.floor((now - at) / 60000)
  if (!Number.isFinite(minutes) || minutes < 1) return tr("刚刚", "just now")
  if (minutes < 60) return tr(`${minutes} 分钟前`, `${minutes}m ago`)
  return minutes < 1440
    ? tr(`${Math.floor(minutes / 60)} 小时前`, `${Math.floor(minutes / 60)}h ago`)
    : tr(`${Math.floor(minutes / 1440)} 天前`, `${Math.floor(minutes / 1440)}d ago`)
}

function status(list, now, tr) {
  if (list.error) return { text: list.error, tone: "danger" }
  if (list.saving) return { text: tr("正在保存……", "Saving…"), tone: "muted" }
  if (list.busy) return { text: tr("正在切换账号……", "Switching accounts…"), tone: "muted" }
  if (list.loading) {
    const progress = `已查询 ${list.done || 0}/${list.total || 0}`
    const age = list.cachedSince && ageText(list.cachedSince, now, tr)
    const cached = age ? tr(`，先显示 ${age}的缓存`, ` · cached ${age}`) : ""
    return { text: tr(progress, `Checking ${list.done || 0}/${list.total || 0}`) + cached, tone: "muted" }
  }
  if (list.readAt) {
    const age = ageText(list.readAt, now, tr)
    return { text: tr(`${age}查询 · 点一个账号切换`, `Updated ${age} · Click to switch`), tone: "muted" }
  }
  return { text: tr("点一个账号切换", "Click an account to switch"), tone: "muted" }
}

// Older hosts expose rename and pause together as editable.
const canRename = r => r.canRename ?? r.editable

function row(r, env, key) {
  const tr = env.tr
  const loading = r.state === "loading"
  const dim = r.state === "paused" || (loading && !r.cached)
  const name = [ui.text(r.name, style.TITLE, { shrink: true, minW: 0 })]
  if (r.secondaryLabel) name.push(ui.text(r.secondaryLabel, style.FAINT, { mono: true }))
  if (r.active) name.push(style.badge(tr("使用中", "Active"), "accent"))
  if(typeof r.available==='boolean')name.push(style.badge(r.available?tr('已收录','Available'):tr('接收登录中','Receiving sign-in'),'subtle'))
  const meta = [r.amount, r.reset].filter(Boolean).join(" · ")
  const sub = r.detail ? ui.text(r.detail, style.LINE, { color: r.state === "paused" || r.state==='receiving' ? "text-muted" : "status-danger" })
    : ui.text(meta || (loading ? tr("查询中", "Checking…") : ""), style.LINE)

  const figure = loading && !r.cached
    ? ui.loader({ size: 14 })
    : ui.text(r.percentText, style.BIG, { color: r.cached ? "text-weak" : style.ink(r.tone) })
  const right = [ui.col({ w: 96, gap: 6, align: "end" }, [
    figure,
    r.state === "ready" || r.cached ? style.track(r.percent, r.cached ? "muted" : r.tone, 3) : ui.box({ h: 3 }),
  ])]

  const anchor = `quota-row-menu-${r.id}`
  const relogin = r.canRelogin && env.relogin
  const canPause = r.canPause ?? r.editable
  const hasMenu = canRename(r) || r.canEditGMID || relogin || canPause || r.canRemove
  async function openMenu(position) {
    if (env.busy || !hasMenu) return
    const items = [{ kind: "group", title: [r.name, r.secondaryLabel].filter(Boolean).join(" · ") }]
    if (relogin) items.push({ id: "relogin", title: tr("重新登录", "Sign in again"), icon: "refresh" })
    if (canRename(r)) items.push({ id: "rename", title: tr("改名", "Rename"), icon: "edit" })
    if (r.canEditGMID) items.push({ id:"gmid",title:tr("修改 GMID", "Edit GMID"), icon:"edit" })
    if (canPause) items.push(r.paused
      ? { id: "resume", title: tr("恢复查询", "Resume checks") }
      : { id: "pause", title: tr("暂停查询", "Pause checks") })
    if (r.canRemove) items.push({ id: "remove", title: tr("删除", "Remove"), danger: true })
    const picked = await env.Menu.OpenAsync({ ...position, label: r.name, items })
    if (!picked || !items.some(item => item.id === picked && item.enabled !== false)) return
    if (picked === "relogin") return env.relogin(r)
    if (picked === "remove") return env.remove(r, position)
    return env.edit(r, picked)
  }
  right.push(ui.iconButton({
    key: anchor, icon: "outline-dots", variant: "ghost-muted", size: "small", label: tr("更多操作", "More actions"), menuTrigger: true,
    disabled: Boolean(env.busy || !hasMenu), onPress: () => openMenu({ anchorKey: anchor, align: "end" }),
  }))
  const body = ui.row(ROW, {
    key: `${key}-pick`,
    role: "button",
    label: `${r.name} ${r.percentText}`,
    selected: r.active,
    opacity: dim ? 0.55 : null,
    disabled: Boolean(env.busy),
    onPress: () => env.select(r),
  }, [
    ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
      ui.row({ gap: 6, align: "center", minW: 0 }, name),
      sub,
    ]),
    ...right,
  ])
  // The row owns normal clicks. Only a frame can receive a context menu.
  return ui.frame({ key, w: "full", radius:ROW.radius, onContextMenu: ({x,y}) => openMenu({x,y}) }, [body])
}

// What differs between a device code and a browser link, as [zh, en].
const SIGN_IN_TEXT = {
  copilot: {
    hint: ["在 github.com/login/device 输入验证码。授权后，OpenCode 会使用新账号。",
      "Enter the code at github.com/login/device. OpenCode will use the new account once authorized."],
    waiting: ["正在获取验证码…", "Requesting device code…"],
    start: ["无法获取 GitHub 验证码。", "Could not get a GitHub device code."],
    renewed: ["验证码已更新，请使用新码。", "Code updated. Use the new code. "],
    next: ["自动换码", "New code"],
    copy: ["复制验证码", "Copy code"],
  },
  openai: {
    hint: ["在打开的 OpenAI 网页登录 ChatGPT。需要其他账号时，请复制链接并在无痕窗口中打开。",
      "Sign in to ChatGPT on the OpenAI page. To use another account, copy the link to a private browser window."],
    waiting: ["正在获取登录链接…", "Requesting sign-in link…"],
    start: ["无法获取 ChatGPT 登录链接。", "Could not get a ChatGPT sign-in link."],
    renewed: ["请使用新的登录链接。", "Open the new sign-in link."],
    next: ["自动换新链接", "New link"],
    copy: ["复制链接", "Copy link"],
  },
  cursor: {
    hint: ["在打开的 cursor.com 网页里登录并确认。授权后，OpenCode 会使用新账号。如果网页显示的是别的账号，请先切换，或把链接复制到无痕窗口打开。",
      "Sign in and confirm on the cursor.com page. OpenCode will use the new account once authorized. If the page shows another account, switch there first or open the link in a private window."],
    waiting: ["正在获取登录链接…", "Requesting sign-in link…"],
    start: ["无法获取登录链接。", "Could not get a sign-in link."],
    renewed: ["链接已更新，旧网页已失效，请重新打开网页。", "Link updated. The old page no longer works, so reopen it. "],
    next: ["自动换新链接", "New link"],
    copy: ["复制链接", "Copy link"],
  },
}

// A temporary step of the existing account dialog. The code or link is never part
// of the list, the quota RPC, the window store or a notification.
function authorization({ signIn, tr, nameOf, addLabel, addAccount, backToAccounts, signInDetail, copySignIn, openPage, now }) {
  const { provider, url, code, error, target } = signIn
  const say = key => tr(...SIGN_IN_TEXT[provider][key])
  const name = nameOf(provider)
  const at = now()
  const title = target ? tr(`重新登录 ${name}`, `Sign in to ${name} again`) : addLabel(provider)
  const body = [ui.dialogHeader({ title, wrapTitle: false })]
  if (target) {
    const who = [target.name, target.secondaryLabel].filter(Boolean).join(" · ")
    body.push(ui.text(tr(`原账号：${who}`, `Original account: ${who}`),
      style.TITLE, { key: "quota-login-target", px: 16, wrap: true, noWrap: false }))
  }
  const line = { w: "full", px: 16, gap: 8, align: "center" }
  if (error) {
    const message = {
      start: say("start"),
      changed: signIn.detail ? signInDetail : tr("无法开始登录，请返回账号列表重新选择。", "Could not start sign-in. Return to the list to choose an account."),
      seat: tr(`这个账号还没有 ${name} 使用权限，开通后可以重试。`, `This account needs ${name} access. Retry after it is enabled.`),
      denied: tr(`${name} 授权失败。`, `${name} authorization failed.`),
    }[error] || signInDetail
    body.push(ui.text(message, style.LINE, { key:`quota-${provider}-error`, role: "alert", px:16, wrap: true, noWrap: false, color: "status-danger" }))
    const buttons=[ui.button({key:`quota-${provider}-back`, text:tr("返回账号列表","Back to accounts"), variant:"ghost-muted",onPress:backToAccounts})]
    if (addAccount && signIn.detail?.code !== 'STALE') buttons.push(ui.button({ key: `quota-${provider}-retry`, text: tr("重试", "Retry"), onPress: addAccount }))
    body.push(ui.row(line, buttons))
  } else if (url && signIn.expires > at) {
    const hint = !target ? say("hint") : provider === "copilot"
      ? tr("请在 github.com/login/device 输入验证码。", "Enter the code at github.com/login/device.")
      : provider === "openai" ? tr("请登录原来的 ChatGPT 账号。", "Sign in to the original ChatGPT account.")
      : tr("在 cursor.com 确认登录原账号。", "Confirm the original account on cursor.com.")
    body.push(ui.text(hint, style.LINE, { px: 16, wrap: true, noWrap: false }))
    body.push(ui.text(login.progress(signIn,tr),style.LINE,{key:`quota-${provider}-progress`,px:16,wrap:true,noWrap:false}))
    const minutes = until => Math.ceil((until - at) / 60000)
    const next = minutes(signIn.expires)
    const total = minutes(signIn.deadline)
    const note = signIn.renewed ? say("renewed") : ""
    const timing = signIn.expires < signIn.deadline
      ? tr(`约 ${next} 分钟后${say("next")}，最多还可等 ${total} 分钟。`, `${say("next")} in ~${next} min · up to ${total} min left.`)
      : tr(`约 ${next} 分钟后结束。`, `Sign-in ends in ~${next} min.`)
    body.push(ui.text(note + timing, style.LINE, { key: `quota-${provider}-time`, px: 16, wrap: true, noWrap: false,
      color: signIn.renewed ? "text-chrome" : "text-muted" }))
    body.push(ui.row(line, [
      code ? ui.text(code, style.BIG, { grow: 1, mono: true, color: "text-chrome" }) : ui.box({ grow: 1 }),
      ui.button({ key: `quota-${provider}-copy`, text: say("copy"), size: "small", icon: "copy", onPress: copySignIn }),
      ui.button({ key: `quota-${provider}-browser`, text: tr("重新打开网页", "Reopen browser"), size: "small", variant: "ghost", onPress: openPage }),
    ]))
  } else {
    const message = signIn.checking || signIn.confirming || signIn.receiving ? login.progress(signIn,tr) : say("waiting")
    body.push(ui.row(line, [ui.loader({ size: 14 }), ui.text(message, style.LINE,{key:`quota-${provider}-progress`,shrink:true,wrap:true,noWrap:false})]))
  }
  return ui.frame({ key: `quota-${provider}-sign-in`, focusReturn: target ? `quota-account-${target.id}` : "quota-accounts-add", w: "full", gap: 12, pb: 16, fill: "bg-base" }, body)
}

/** The dialog body. `list` is the server's snapshot for one provider. */
function render(list, env) {
  if (env.signIn?.provider === list.provider) return authorization(env)
  const now = env.now()
  const tr = env.tr
  const line = status(list, now, tr)
  const rows = (list.rows || []).map(r => row(r, env, `quota-account-${r.id}`))
  const body = rows.length
    ? ui.col({ w: "full", gap: 2, px: 8, maxH: 460, scrollY: true }, rows)
    : ui.col({ w: "full", px: 16, py: 24, align: "center" }, [
      list.loading || (!list.version && !list.error) ? ui.loader({ size: 16 }) : ui.text(list.error || tr("没有可显示的账号", "No accounts to show"), style.LINE),
    ])
  const footer = [
    ui.text(line.text, style.LINE, { color: line.tone === "danger" ? "status-danger" : "text-muted", grow: 1, shrink: true, minW: 0 }),
  ]
  if (env.addAccount) footer.push(ui.button({
    key: "quota-accounts-add", text: tr("添加账号", "Add account"), icon: "plus", variant: "ghost-muted", size: "small",
    disabled: Boolean(list.busy), onPress: env.addAccount,
  }))
  footer.push(ui.button({
    key: "quota-accounts-refresh", text: tr("重新查询", "Refresh"), icon: "refresh", variant: "ghost-muted", size: "small",
    loading: Boolean(list.loading), disabled: Boolean(list.loading || list.busy), onPress: env.refresh,
  }))
  const children = [
    ui.dialogHeader({ title: list.provider === "copilot" ? tr("Copilot 账号", "Copilot accounts") : tr(`${env.nameOf(list.provider)} 账号`, `${env.nameOf(list.provider)} accounts`),
      description: tr("按剩余额度从多到少排列，灰色数字是上次的缓存", "Highest remaining quota first. Gray figures show the last cached reading."),
      wrapTitle: false }),
  ]
  if (list.notice) children.push(ui.text(list.notice, style.LINE, { px: 16, wrap: true, noWrap: false }))
  children.push(body)
  children.push(ui.row({ key: "quota-accounts-footer", w: "full", px: 16, py: 12, gap: 8, align: "center" }, footer))
  return ui.col({ key: "quota-accounts", w: "full", gap: 8, fill: "bg-base" }, children)
}

module.exports = { render }
