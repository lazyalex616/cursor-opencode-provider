// Desktop's require and the terminal's module loader share these named
// exports. Only OpenCode owns OAuth attempts.
const methods = {
  copilot: {
    name: "GitHub Copilot", integrationID: "github-copilot",
    body: { methodID: "device", answer: { deploymentType: "github.com" } },
    page: /^https:\/\/github\.com\/login\/device$/,
    code: /^Enter code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})$/i,
    noSeat: /not signed up for GitHub Copilot|does not have GitHub Copilot access/i,
  },
  openai: {
    name: "ChatGPT", integrationID: "openai", body: { methodID: "chatgpt-browser" },
    page: /^https:\/\/auth\.openai\.com\/oauth\/authorize\?[^#\s\\]+$/,
  },
  cursor: {
    integrationID: "cursor", body: { methodID: "oauth" },
    page: /^https:\/\/cursor\.com\/loginDeepControl\?[\w=&%.~-]+$/,
    life: 5 * 60_000,
  },
}
const windows = 5
// The browser link can expire before the native attempt. Allow the host to
// finish reporting that same attempt, within its own and the dialog's limits.
const receiptGrace = 15_000

function progress(flow, tr) {
  if (flow.checking) return tr('正在核对当前登录的用户…', 'Checking the signed-in user…')
  if (flow.confirming) return tr("已收到网页授权，正在核对登录结果…", "Browser authorization received. Verifying the sign-in…")
  if (flow.receiving) return tr("链接已到期，正在等待本次授权的最终结果…", "The link expired. Waiting for the final result of this attempt…")
  if (!flow.url) return tr('正在准备登录…', 'Preparing sign-in…')
  if (flow.renewed && !flow.code) return tr("上一个链接没有完成授权。请打开新链接并确认。", "The previous link did not complete. Open the new link and confirm.")
  const seconds = flow.waitingSeconds || 0
  return tr(`正在等待 OpenCode 收到网页确认，已等待 ${seconds} 秒。`, `Waiting for OpenCode to receive browser confirmation (${seconds}s).`)
}

// Every managed account change is shared. A saved write or launched sync still
// cannot establish receipt by another device.
function scopeNote(provider, result, tr) {
  if (!result) return ''
  if(result.sync && typeof result.sync==='object'){
    const aliases=value=>Array.isArray(value)?[...new Set(value.map(displayUser).filter(Boolean))]:[]
    const received=aliases(result.sync.received),pending=aliases(result.sync.pending)
    if(received.length || pending.length)return [
      received.length?tr(`已确认接收：${received.join('、')}`,`Confirmed received: ${received.join(', ')}`):'',
      pending.length?tr(`等待接收：${pending.join('、')}`,`Waiting for: ${pending.join(', ')}`):'',
    ].filter(Boolean).join(tr('；','; '))
  }
  if (result.scope === "local") return result.renewed
    ? tr("已在本机验证新登录。若旧登录仍有效，可在列表中单独移除。", "New sign-in verified locally. You can remove the old sign-in separately if it is still listed.")
    : tr("仅在当前 OpenCode 服务生效。", "Applied to this OpenCode server only.")
  if (result.shared === false) return tr('账号信息已保存，但尚未确认同步。', 'Account details were saved, but sync is not confirmed.')
  if (result.published === true) return tr('账号信息已保存并发起同步，尚未确认其他电脑收到。', 'Account details saved and sync started. Delivery to other devices is unconfirmed.')
  if (result.shared === true) return tr('账号信息已保存，等待自动同步到所有电脑。', 'Account details saved. Waiting for automatic sync to all devices.')
  return ''
}

// Only backend-designated display text can identify a mismatched user. Never
// stringify an identity object or show a provider response or connection ID.
function displayUser(value) {
  return typeof value === 'string' && value.trim() && value.length <= 160 &&
    !/[\p{Cc}\p{Cf}]/u.test(value) && !/https?:\/\/|(?:Bearer\s|\b(?:access|refresh|cookie|token)\s*[:=])/i.test(value)
    ? value.trim() : ''
}

// Only fixed messages from the account service are suitable for a dialog.
// Never display the raw OAuth response, a callback URL or an account key.
function issue(outcome, tr, fallback) {
  const code = outcome?.result?.code
  switch (code) {
    case 'LOCAL_IDENTITY': return tr('无法核实原用户。请用“添加账号”重新登录，然后检查当前账号。', 'Cannot verify the original user. Use Add account to sign in again, then check the active account.')
    case 'LOCAL_MISMATCH': return tr('登录用户与原用户不符。请检查 OpenCode 的当前账号。', 'The new sign-in belongs to a different user. Check the active account in OpenCode.')
    case 'LOCAL_UNVERIFIED': return tr('无法核实本次登录结果，请查看 OpenCode 的当前账号。', 'Could not verify this sign-in. Check the active account in OpenCode.')
    case 'CLIENT_UPDATE': return tr('请更新额度面板后再重新登录。', 'Update the quota sidebar before signing in again.')
    case 'AMBIGUOUS': return tr('无法区分多条符合条件的登录，未关联。', 'Several sign-ins could match. Nothing was linked.')
    case 'USER_MISMATCH': {
      const actual = [...new Set(['name','login','email'].map(key=>displayUser(outcome.result.actual?.[key])).filter(Boolean))].join(' · ')
      return actual ? tr(`本次登录的是 ${actual}，不是原账号。原账号和新登录均已保留。`, `Signed in as ${actual}, not the original account. Both sign-ins were kept.`)
        : tr('本次登录的是另一位用户，原账号和新登录均已保留。服务未返回可显示的用户名。', 'A different user signed in. Both sign-ins were kept. The service returned no displayable user name.')
    }
    case 'IDENTITY': return tr('无法读取本次登录的用户信息，原账号和新登录均已保留。', 'Could not read the signed-in user. Both sign-ins were kept.')
    case 'IDENTITY_UNCONFIRMED': return outcome.result.kept === true
      ? tr('暂时无法确认本次登录的用户，原账号未替换。新登录已另行保存，不会覆盖原账号。', 'Could not confirm the signed-in user. The original account was not replaced. The new sign-in was saved separately.')
      : tr('暂时无法确认本次登录的用户，原账号未替换。尚未确认新登录的保存结果。', 'Could not confirm the signed-in user. The original account was not replaced. Saving the new sign-in is unconfirmed.')
    case 'STALE': return tr('原登录或账号列表已变更，请返回列表重新选择。', 'The original login or account list changed. Return to the list and select it again.')
    case 'CANCELLED': return tr('本次登录已取消，未替换原登录。', 'This attempt was cancelled. Your original sign-in was kept.')
    case 'NO_CALLBACK': return tr('OpenCode 未收到可核实的本次登录结果，未替换原登录。', 'OpenCode received no verifiable result for this attempt. Your original sign-in was kept.')
    case 'BUSY': return tr('另一个窗口正在登录，或账号正在同步。请稍后再试。', 'Another sign-in or account sync is in progress. Try again shortly.')
  }
  if (outcome?.error==='confirmation' || outcome?.error==='check') return fallback || tr('OpenCode 尚未确认账号保存结果，请返回列表查看。', 'OpenCode could not confirm the account save. Check the account list.')
  if (outcome?.error==='expired') return tr('本次授权已过期，OpenCode 未及时收到确认。', 'This authorization expired before OpenCode could confirm the result.')
  if (outcome?.error==='interrupted') return tr('OpenCode 找不到这次授权。请重试。', 'OpenCode lost track of this sign-in. Try again.')
  if (outcome?.error==='status') return tr('OpenCode 暂时无法确认网页授权结果。请检查连接。', 'OpenCode could not check the browser result. Check your connection.')
  return fallback || tr('登录未完成，请重试。', 'Sign-in did not finish. Try again.')
}

// Closing can race both begin and connect. Each installed cleanup belongs to
// just one server and is consumed once, including when an answer arrives late.
async function cancel(flow) {
  const tasks = [flow?.abandon, flow?.cancelAttempt].filter(Boolean)
  if (flow) {
    flow.abandon = flow.cancelAttempt = null
    flow.url = flow.code = null
  }
  await Promise.all(tasks.map(async fn => { try { await fn() } catch {} }))
}

async function poll(flow, host, id) {
  let failures = 0
  while (host.current()) {
    if (!host.ready()) return "status"
    let reply
    try { reply = await host.request("GET", id) }
    catch { reply = { ok: false, status: 0 } }
    if (!host.current() || !host.ready()) return "status"
    const state = reply.ok && reply.json?.data
    if (state?.time && (state.time.created !== flow.started || state.time.expires !== flow.hostExpires)) return 'status'
    if (state?.status === "pending") {
      failures = 0
      const now = host.now()
      if (now >= flow.receiveUntil) return "expired"
      const seconds = Math.max(0, Math.floor((now - flow.started) / 1000))
      if (now >= flow.expires) {
        flow.url = flow.code = null
        flow.receiving = true
      }
      if (seconds !== flow.waitingSeconds) {
        flow.waitingSeconds = seconds
        host.changed('progress')
      }
    } else if (["complete", "expired", "failed"].includes(state?.status)) {
      flow.cancelAttempt = null
      // A successful reply delivered after this window closed may already
      // have created a temporary row. Retire its ticket before another try.
      if (state.status === "complete" && host.now() >= flow.receiveUntil) return "late"
      if (state.status !== "failed") return state.status
      if (/\bexpired_token\b|\bPoll timed out\b/.test(state.message)) return "expired"
      return methods[flow.provider].noSeat?.test(state.message) ? "seat" : "denied"
    } else if (reply.status === 404 || reply.status === 0 || reply.status >= 500) {
      if (++failures >= 3 || host.now() >= flow.deadline) {
        if (reply.status !== 404) return "status"
        if (reply.json?._tag === "IntegrationAttemptNotFoundError") flow.cancelAttempt = null
        return "interrupted"
      }
    } else return "status"
    await host.wait()
  }
  return "status"
}

async function run(flow, host) {
  const method = methods[flow.provider]
  if (!method || (flow.target && !host.associate)) return { error: "changed" }
  try {
    let ticket, label
    if (host.associate) {
      const start = await host.associate({ stage: "begin", ...(flow.target ? { id: flow.target.id } : {}) })
      if (!start?.ok || !start.ticket) return { error: "changed", result:start }
      ticket = start.ticket
      flow.abandon = () => host.associate({ stage: "cancel", ticket })
      label = start.label
      if (!label) return {error:'changed'}
    }
    let round = 1, recovered = false
    while (host.current()) {
      if (!host.ready()) return { error: "status" }
      if (flow.deadline && host.now() >= flow.deadline) return { error: "expired" }
      const body = label ? { ...method.body, label } : method.body
      const start = await host.request("POST", null, body)
      const auth = start.ok && start.json?.data
      if (!/^con_[a-zA-Z0-9_-]+$/.test(auth?.attemptID)) return { error: "start" }
      const id = auth.attemptID
      flow.cancelAttempt = async () => (await host.request("DELETE", id)).ok
      if (!host.current() || !host.ready()) return { error: "status" }
      const code = method.code?.exec(auth.instructions)?.[1]
      const { created, expires } = auth.time || {}
      if (auth.mode !== "auto" || !method.page.test(auth.url) || (method.code && !code) ||
          !Number.isFinite(created) || !Number.isFinite(expires) || expires <= created || expires <= host.now()) return { error: "start" }
      const life = Math.min(expires - created, method.life || Infinity)
      flow.deadline ??= created + windows * life
      flow.started = created
      flow.hostExpires = expires
      flow.expires = Math.min(created + life, flow.deadline)
      flow.receiveUntil = Math.min(flow.deadline, expires, flow.expires + (flow.provider === 'cursor' ? receiptGrace : 0))
      flow.waitingSeconds = 0
      flow.receiving = false
      if (host.now() >= flow.expires) return { error: "expired" }
      flow.url = auth.url
      flow.code = code
      host.changed('link')
      const outcome = await poll(flow, host, id)
      if (!host.current() || !host.ready()) return { error: "status" }
      if (outcome === "late") return { error: "expired" }
      if (outcome === "complete") {
        flow.url = flow.code = null
        if (!ticket) return { ok: true }
        flow.confirming = true
        host.changed()
        let result
        try { result = await host.associate({ stage: "complete", ticket }) }
        catch { return { error: "confirmation" } }
        if (!result?.ok) return { error: "confirmation", result }
        flow.abandon = null
        return { ok: true, result }
      }
      if (outcome === "interrupted") {
        if (recovered) return { error: outcome }
        recovered = true
      } else if (outcome !== "expired") return { error: outcome }
      else if (++round > windows) return { error: "expired" }
      if (host.now() >= flow.deadline) return { error: "expired" }
      flow.url = flow.code = null
      flow.renewed = true
      host.changed()
      const end = flow.cancelAttempt
      flow.cancelAttempt = null
      if (end && !(await end())) return { error: outcome === "interrupted" ? "interrupted" : "status" }
    }
    return { error: "status" }
  } catch { return { error: flow.url ? "status" : "start" } }
  finally { await cancel(flow) }
}

export { methods, run, cancel, progress, issue, scopeNote }
