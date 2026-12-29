// Server only. Use the host's credential snapshot for this pass, never a client
// input, saved account file or browser session.
import { createHmac, randomBytes } from "node:crypto";
import { quotaTime } from "./time.mjs";

export const INTEGRATIONS = ["github-copilot", "cursor", "openai"];

export function activeLoginsFrom(rows, ids = INTEGRATIONS) {
  const logins = Object.create(null);
  for (const row of rows) {
    if (row?.active !== true && row?.active !== 1) continue;
    const id = row.integrationID;
    if (!ids.includes(id) || !INTEGRATIONS.includes(id)) continue;
    if (logins[id]) logins[id] = { error: "More than one active login" };
    else if (!row.value || typeof row.value !== "object") logins[id] = { error: "Invalid login" };
    else logins[id] = { id: row.id, label: row.label, value: row.value };
  }
  return logins;
}

// These are process-local reading bindings, not persistent account identities.
// A changed credential must invalidate stale numbers even for the same user.
const salt = randomBytes(32);
function accountKey(login, ...scope) {
  return createHmac("sha256", salt)
    .update(JSON.stringify([login.id, login.value.access, ...scope]))
    .digest("hex");
}

const blocked = error => ({ error, blocked: true });
const text = value => typeof value === "string" && /^[\x21-\x7e]+$/.test(value);
const date = value => quotaTime(value) ? value : null;

// DashboardService reports team IDs as positive int32 values.
function teamNumber(value) {
  const id = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isInteger(id) && id > 0 && id <= 2_147_483_647 ? String(id) : undefined;
}

export function cursorScope(value, configured) {
  const metadata = value?.metadata?.teamID ?? value?.metadata?.teamId;
  return teamNumber(configured) ?? (metadata == null ? null : teamNumber(metadata));
}

// A provider header describes the whole provider, not an individual OAuth row.
export async function cursorTeamId(ctx) {
  if (!ctx.provider?.get) return;
  for (const providerID of ["grokbuild", "cursor"]) {
    try {
      const headers = (await ctx.provider.get({ providerID }))?.data?.headers;
      if (!headers || typeof headers !== "object") continue;
      const name = "x-cursor-team-id";
      const values = typeof headers.get === "function"
        ? [headers.get(name)].filter(value => value != null)
        : Object.entries(headers).filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
      if (!values.length) continue;
      return values.length === 1 && typeof values[0] === "string" ? teamNumber(values[0]) : undefined;
    } catch { /* The host may only have the legacy provider. */ }
  }
}

// Native OAuth owns validation. Keep the complete subject for local identity;
// a shortened cookie identifier or optional metadata cannot replace it.
export function cursorSubject(value) {
  try {
    const subject=JSON.parse(Buffer.from(String(value?.access).split('.')[1],'base64url').toString('utf8'))?.sub;
    return typeof subject==='string' && subject.length>0 && subject.length<=1024 && !/[\s\p{Cc}\p{Cf}]/u.test(subject) ? subject : null;
  } catch { return null; }
}

// Never follow a redirect with credentials. Retry transient failures once.
// Provider response text and exceptions can contain secrets.
async function request(fetchImpl, url, headers, parse, retryEmpty = false) {
  let result;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "application/json", "User-Agent": "opencode-quota-sidebar", ...headers },
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      });
      if (response.ok) {
        result = parse(await response.json());
        if (!result.error || !retryEmpty || result.blocked) break;
      } else {
        void response.body?.cancel().catch(() => {});
        const code = response.status;
        if (code === 401) return { ...blocked("Sign in again (HTTP 401)"), expired: true };
        if (code === 403) return blocked("Access denied (HTTP 403)");
        result = { error: `HTTP ${code}` };
        if (code < 500 && code !== 408) break;
      }
    } catch (err) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") return { error: "Request timed out" };
      result = { error: err instanceof SyntaxError ? "Invalid usage response" : "Network error" };
    }
  }
  return result;
}

function number(value) {
  if (typeof value === "string" && value.trim()) value = Number(value);
  return Number.isFinite(value) ? value : null;
}

const unlimited = reset => ({ unlimited: true, percent: 100, total: null, used: null, remaining: null, reset });

export function interpretCopilot(body) {
  const q = body?.quota_snapshots?.premium_interactions;
  const reset = date(body?.quota_reset_date) ?? date(q?.quota_reset_at);
  const resetAt = [body?.quota_reset_date_utc, q?.quota_reset_at].find(v => quotaTime(v)?.ms != null);
  if (q?.unlimited === true) return { ...unlimited(reset), resetAt };
  const percent = number(q?.percent_remaining);
  const total = number(q?.entitlement);
  const raw = q?.quota_remaining ?? q?.remaining;
  const remaining = number(raw);
  // Occasionally an empty snapshot arrives with HTTP 200 and "100% left"
  // alongside zero remaining credits. Never display it as a full allowance.
  if (!q || percent === null || percent < 0 || percent > 100
    || (Object.hasOwn(q, "entitlement") && !(total > 0))
    || (raw != null && remaining === null)
    || (remaining !== null && (remaining < 0 || (total !== null && remaining > total)))
    || (remaining === 0 && percent === 100)) {
    return { error: "No usable Copilot quota snapshot" };
  }
  const reported = number(q.credits_used);
  const used = reported !== null && reported >= 0 ? reported
    : total !== null && remaining !== null ? total - remaining : null;
  return { unlimited: false, percent, total, used, remaining, reset, resetAt };
}

// A workspace may contain several users. Never match a re-login by accountID,
// email, organization, display label or a truncated subject. OpenCode has
// already authenticated the credential; these claims are only a comparison key.
export function chatgptSubject(value) {
  try {
    const parts = value?.access?.split(".");
    if (parts?.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const user = payload.sub || payload["https://api.openai.com/auth"]?.chatgpt_user_id;
    const issuer = payload.iss ?? "https://auth.openai.com";
    if (![issuer, user].every(key => text(key) && key.length <= 1024)) return null;
    return JSON.stringify([issuer, user]);
  } catch { return null; }
}

function githubCom(auth) {
  const meta = auth.metadata;
  // Never send a token for a custom GitHub Enterprise deployment to github.com.
  return !(auth.enterpriseUrl || auth.enterpriseURL || meta?.enterpriseUrl || meta?.enterpriseURL
    || (meta?.apiEndpoint && !/^https:\/\/(?:[\w-]+\.)*githubcopilot\.com\/?$/i.test(meta.apiEndpoint)));
}

export async function loginSubject(provider, value, fetchImpl = globalThis.fetch) {
  if (value?.type !== "oauth" || !text(value.access)) return null;
  if (provider === "openai") return chatgptSubject(value);
  if (provider === "cursor") return cursorSubject(value);
  if (provider !== "copilot" || !githubCom(value)) return null;
  const reply = await request(fetchImpl, "https://api.github.com/user", {
    Authorization: `token ${value.access}`,
  }, body => ({ id: body?.id }));
  return Number.isSafeInteger(reply.id) && reply.id > 0 ? String(reply.id) : null;
}

async function copilot(login, fetchImpl) {
  const auth = login.value;
  if (!text(auth.access)) return blocked("Sign in to GitHub Copilot");
  if (!githubCom(auth)) return blocked("Only GitHub.com Copilot accounts are supported");
  const result = await request(fetchImpl, "https://api.github.com/copilot_internal/user", {
    Authorization: `token ${auth.access}`,
  }, interpretCopilot, true);
  return { unit: "AI Credits", accountKey: accountKey(login, "copilot"), ...result };
}

// A personal plan may report usage in cents, a used percentage, or both.
// Preserve an explicit percentage and leave unreported dollar amounts blank.
function personalPlan(plan, reset) {
  if (!plan || (plan.enabled !== undefined && plan.enabled !== true)) return;
  const read = value => typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value) ? null : number(value);
  const limit = read(plan.limit), used = read(plan.used), left = read(plan.remaining), percent = read(plan.totalPercentUsed);
  if ((plan.limit != null && !(limit > 0)) || (plan.used != null && (used === null || used < 0)) ||
      (plan.remaining != null && (left === null || left < 0 || (limit !== null && left > limit))) ||
      (plan.totalPercentUsed != null && (percent === null || percent < 0))) return;
  const remaining = left ?? (used !== null && limit !== null ? Math.max(0, limit - used) : null);
  const spent = used ?? (remaining !== null && limit !== null ? limit - remaining : null);
  const available = percent !== null ? Math.max(0, 100 - percent)
    : remaining !== null && limit > 0 ? remaining / limit * 100 : null;
  if (available === null) return;
  const dollars = cents => cents === null ? null : cents / 100;
  return { unlimited: false, percent: available, reset, total: dollars(limit), used: dollars(spent), remaining: dollars(remaining) };
}

export function interpretCursor(body) {
  const reset = date(body?.billingCycleEnd);
  if (body?.isUnlimited === true) return unlimited(reset);
  const personal = personalPlan(body?.individualUsage?.plan, reset);
  if (personal) return personal;
  const plan = body?.individualUsage?.overall;
  if (plan?.enabled !== true || !Number.isFinite(plan.limit) || plan.limit <= 0
    || !Number.isFinite(plan.remaining) || plan.remaining < 0 || plan.remaining > plan.limit) {
    return { error: "No personal Cursor allowance" };
  }
  // Cursor reports cents. Team and on-demand balances are separate.
  const used = Number.isFinite(plan.used) && plan.used >= 0 && plan.used <= plan.limit
    ? plan.used : plan.limit - plan.remaining;
  return {
    unlimited: false, percent: plan.remaining / plan.limit * 100, reset,
    total: plan.limit / 100, remaining: plan.remaining / 100, used: used / 100,
  };
}

async function cursor(login, fetchImpl) {
  const { access } = login.value;
  if (!text(access) || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(access)) return blocked("Sign in to Cursor");
  // The dashboard cookie uses the subject suffix, which can differ from the
  // provider's user ID. The server validates the token, not this local decoder.
  let claims;
  try { claims = JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString()); }
  catch { return blocked("Invalid Cursor login"); }
  const user = typeof claims?.sub === "string" && claims.sub.split("|").pop();
  if (!text(user)) return blocked("Unknown Cursor account");
  const expiresAt = Number.isSafeInteger(claims.exp) ? claims.exp * 1000 : null;
  if (expiresAt !== null && expiresAt <= Date.now()) return { ...blocked("Cursor login expired"), expiresAt };
  const team = cursorScope(login.value, login.teamId);
  if (team === undefined) return blocked("Invalid Cursor login metadata");
  const url = new URL("https://cursor.com/api/usage-summary");
  if (team != null) url.searchParams.set("teamId", String(team));
  const result = await request(fetchImpl, url.href, {
    Cookie: "WorkosCursorSessionToken=" + encodeURIComponent(`${user}::${access}`),
  }, interpretCursor);
  // A 403 for the configured scope invalidates the reading, not the sign-in.
  // Omit the binding so an old allowance cannot be reused after a denial.
  if (result.blocked && !result.expired && teamNumber(login.teamId)) return { error: result.error, expiresAt };
  const scopeKey = accountKey(login, "cursor", team);
  return { unit: "USD", accountKey: accountKey(login, "cursor"), scopeKey, expiresAt, ...result };
}

function period(seconds, fallback) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return fallback;
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  return seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
}

export function interpretOpenai(body, now = Date.now()) {
  const windows = [];
  for (const [key, fallback] of [["primary_window", "Primary"], ["secondary_window", "Secondary"]]) {
    const w = body?.rate_limit?.[key];
    if (w == null) continue;
    const used = w.used_percent;
    if (!Number.isFinite(used) || used < 0 || used > 100) return { error: "Invalid Codex usage" };
    const reset = Number.isSafeInteger(w.reset_at) && w.reset_at > 0 ? w.reset_at * 1000
      : Number.isSafeInteger(w.reset_after_seconds) && w.reset_after_seconds > 0
        ? now + w.reset_after_seconds * 1000 : null;
    windows.push({ period: period(w.limit_window_seconds, fallback), percent: 100 - used, reset });
  }
  if (!windows.length) return { error: "No Codex usage windows" };
  // Both limits apply. Averages can hide an exhausted window.
  const tightest = windows.reduce((a, b) => a.percent <= b.percent ? a : b);
  return { percent: tightest.percent, reset: tightest.reset, windows };
}

async function openai(login, fetchImpl) {
  const auth = login.value;
  const account = auth.metadata?.accountID ?? auth.metadata?.accountId ?? auth.accountId;
  if (!text(auth.access) || !text(account)) return blocked("Sign in to ChatGPT to see Codex limits");
  const result = await request(fetchImpl, "https://chatgpt.com/backend-api/wham/usage", {
    Authorization: `Bearer ${auth.access}`, "ChatGPT-Account-Id": account,
  }, body => body?.account_id === account ? interpretOpenai(body) : blocked("ChatGPT account mismatch"));
  const expiresAt = Number.isFinite(auth.expires) && auth.expires > 0 ? auth.expires : null;
  return { accountKey: accountKey(login, "openai", account), expiresAt, ...result };
}

export function sidebarReading(reading, now = Date.now()) {
  const expiresText = quotaTime(reading.expiresAt)?.text ?? null;
  if (reading.error || reading.disconnected) return expiresText ? { ...reading, expiresText } : reading;
  const reset = quotaTime(reading.resetAt) ?? quotaTime(reading.reset);
  const p = reading.percent;
  return {
    ...reading, expiresText, readAt: reading.readAt ?? now,
    resetText: reset?.text ?? null, resetMs: reset?.ms ?? null,
    ...(reading.windows ? { windows: reading.windows.map(w => sidebarReading(w, now)) } : {}),
    percentText: reading.unlimited ? "∞" : `${p.toFixed(2)}%`,
    tone: p < 10 ? "danger" : p < 25 ? "warning" : "normal",
  };
}

const readers = {
  copilot: ["github-copilot", copilot],
  cursor: ["cursor", cursor],
  openai: ["openai", openai],
};

// Locations may be watching the same login. Share only an unfinished read
// of the identical credential and allowance. A new pass in the same hub
// (for example after switching away and back) must start its own request.
const pending = new Map();
async function readOnce(owner, key, login, read, fetchImpl) {
  if (!owner) return read(login, fetchImpl);
  const id = accountKey(login, key, login.value, login.teamId);
  const previous = pending.get(id);
  if (previous && !previous.owners.has(owner)) {
    previous.owners.add(owner);
    return previous.result;
  }
  const entry = { owners: new Set([owner]), result: read(login, fetchImpl) };
  pending.set(id, entry);
  try { return await entry.result; }
  finally { if (pending.get(id) === entry) pending.delete(id); }
}

// Emit each card independently. Never attach credential records or upstream
// error messages to the object returned to the caller.
export async function readActive(logins, onCard = () => {}, keys = Object.keys(readers), fetchImpl = globalThis.fetch, owner) {
  const result = {};
  await Promise.all(Object.entries(readers).map(async ([key, [id, read]]) => {
    if (!keys.includes(key)) return;
    try {
      const login = logins[id];
      if (!login) result[key] = { disconnected: true };
      else if (login.error || !login.value) result[key] = blocked("Cannot identify the active login");
      else if (login.value.type !== "oauth") result[key] = blocked("OAuth sign-in required");
      else result[key] = sidebarReading(await readOnce(owner, key, login, read, fetchImpl));
    } catch {
      result[key] = { error: "Could not read usage" };
    }
    onCard(key, result[key]);
  }));
  return result;
}
