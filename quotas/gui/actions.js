// Shared client decisions. Only the native client sees OpenCode connection IDs.
function removalError(code, tr) {
  switch (code) {
    case "ACTIVE": return tr("正在使用这个账号。请先选择其他账号。", "This account is active. Select another account first.")
    case "LAST": return tr("这是最后一个可用账号，不能删除。", "The last available account cannot be removed.")
    case "BUSY": return tr("账号正在使用或同步中，请稍后重试。", "This account is busy. Try again shortly.")
    case "PENDING": return tr("正在核实删除结果。重试只会核对和保存，不会再次删除。", "The removal result is pending. Retry to verify and finish saving without deleting again.")
    case "CONFLICT": return tr("账号在删除期间发生变化，未确认全部删除，请刷新列表。", "The account changed during removal. Deletion on all devices is unconfirmed. Refresh the list.")
    case "REFUSED": return tr("未能删除账号，原记录已保留。", "The account could not be removed. The original record was kept.")
    case "SIGN_IN": case "PENDING_SIGN_IN": return tr("登录尚未结束，请先完成或取消。", "Finish or cancel the pending sign-in first.")
    case "UNAVAILABLE": return tr("无法核实删除结果，请刷新列表。", "Could not verify the removal. Refresh the list.")
    case "NATIVE_DUPLICATE": return tr("OpenCode 的登录名称重复，无法确认要删除哪一个。请先在 OpenCode 中区分这些登录。", "Several native OpenCode logins have the same name. Give them distinct names in OpenCode first.")
    case "DUPLICATE_LABEL": return tr("多个账号显示相同，请先给它们设置不同的名称。", "Several accounts look identical. Give them distinct names before removing one.")
    case "AMBIGUOUS": case "IDENTITY": return tr("无法确定本次选择的账号，请刷新后重选。", "Could not identify the selected account. Refresh and select it again.")
    default: return tr("账号已变化或确认已过期，请重新选择。", "The account changed or confirmation expired. Select it again.")
  }
}

// Each client controls the choice and confirmation UI. Nothing in the list
// or in the confirmation request can supply a provider's native connection ID.
async function remove({provider, row, tr, confirm, call, current, update, connections, disconnect, reload}) {
  const fail = code => ({error:removalError(code,tr)})
  if (!row.canRemove || row.removeBlock) return fail(row.removeBlock || "IDENTITY")
  if (!current()) return {cancelled:true}
  const local = row.scope === "local"
  const scope = local ? "local" : "shared"
  const preview = await call({provider, stage:"prepare", id:row.id, scope})
  if (!preview?.ok || !preview.ticket) return fail(preview?.code)
  const {summary, ticket} = preview
  const cancel = async () => { try { await call({provider,stage:"cancel",ticket}) } catch {} }
  if (!current() || summary?.provider !== provider || summary.name !== row.name || summary.scope !== scope ||
      ![0,1].includes(summary.disconnectCount) || !Number.isSafeInteger(summary.linkedCount) || summary.linkedCount < summary.disconnectCount ||
      (summary.secondaryLabel != null && (typeof summary.secondaryLabel !== "string" ||
        (summary.secondaryLabel && summary.secondaryLabel.toLowerCase() !== String(row.secondaryLabel || "").toLowerCase())))) {
    await cancel(); return fail("STALE")
  }
  const who = [row.name,row.secondaryLabel].filter(Boolean).join(" · ")
  const title = tr(`删除 ${who}？`, `Remove ${who}?`)
  const body = local ? tr("仅从当前 OpenCode 服务移除这个登录。", "Remove this login from this OpenCode server only.")
    : tr('将从所有自动同步电脑删除这个账号及其登录信息。离线电脑会在下次同步时删除。',
    'Delete this account and its sign-in details from every automatically synced device. Offline devices will remove it at the next sync.')
  let accepted = false
  try { accepted = await confirm(title,body,tr("确认删除", "Remove")) === true && current() }
  finally { if (!accepted) await cancel() }
  if (!accepted) return {cancelled:true}
  if (local) {
    const integrationID = provider === "copilot" ? "github-copilot" : provider
    if (!["openai", "cursor", "github-copilot"].includes(integrationID) || !summary.connectionLabel ||
        !connections || !disconnect || !reload || summary.disconnectCount !== 1 || summary.linkedCount !== 1) {
      await cancel(); return fail("STALE")
    }
    const inventory = async () => {
      const info = await connections(integrationID)
      if (!current() || info?.id !== integrationID || !Array.isArray(info.connections)) throw Error()
      return info.connections
    }
    try {
      const matches = (await inventory()).filter(c => c?.type === "credential" && c.method === "oauth" &&
        !c.experimental?.identity && c.label === summary.connectionLabel)
      if (matches.length !== 1 || typeof matches[0].id !== "string" || !/^[A-Za-z0-9_-]+$/.test(matches[0].id)) {
        await cancel(); return fail("IDENTITY")
      }
      const id = matches[0].id
      const grant = await call({provider, stage:"confirm", ticket, confirmed:true})
      if (!current() || !grant?.ok || grant.scope !== "local") return fail(grant?.code || "STALE")
      await disconnect(id)
      if (!current() || (await inventory()).some(c => c?.id === id)) return fail("UNAVAILABLE")
      return { ok:true, scope:"local" }
    } catch { return fail("UNAVAILABLE") }
    finally { if (current()) await reload() }
  }
  for (;;) {
    const result = await call({provider,stage:"confirm",ticket,confirmed:true})
    if (result?.list) update(result.list)
    if (result?.ok) return result
    if (!["BUSY","PENDING"].includes(result?.code)) return fail(result?.code || "UNAVAILABLE")
    const retry = `${body}\n${removalError(result.code,tr)}`
    if (!current() || (await confirm(title,retry,tr("重试", "Retry"))) !== true || !current()) {
      if (result.code === "BUSY") await cancel()
      return result.code === "PENDING" ? fail(result.code) : {cancelled:true}
    }
  }
}

export { remove, removalError }
