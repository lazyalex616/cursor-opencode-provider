import assert from "node:assert/strict";
import test from "node:test";
import {
  activeLoginsFrom, cursorSubject, interpretCopilot, interpretCursor, interpretOpenai, readActive, sidebarReading,
} from "../lib/providers.mjs";

const premium = fields => ({ quota_snapshots: { premium_interactions: fields } });
const usage = { individualUsage: { overall: { enabled: true, limit: 5000, remaining: 1225 } } };
const limits = { rate_limit: { primary_window: { used_percent: 32, limit_window_seconds: 18000 } } };
const cursorToken = claims => ["head", Buffer.from(JSON.stringify(claims)).toString("base64url"), "tail"].join(".");
const credential = value => ({
  id: "sample-id", label: "sample-name",
  value: { type: "oauth", refresh: "fixture-refresh", ...value },
});
const copilot = credential({
  methodID: "device", access: "fixture-copilot", refresh: "fixture-copilot", expires: 0,
  metadata: { apiEndpoint: "https://api.business.githubcopilot.com" },
});
const cursor = credential({
  access: cursorToken({ sub: "issuer|test-user" }), metadata: { userID: "separate-id", teamID: 42 },
});
const openai = credential({ access: "fixture-chat", metadata: { accountID: "sample-account" } });

test("only active credentials in scope are used, ambiguous accounts fail independently", async () => {
  const rows = [
    { ...copilot, active: true, integrationID: "github-copilot" },
    { ...openai, active: false, integrationID: "openai" },
    { ...cursor, active: 1, integrationID: "cursor" },
    { ...cursor, active: true, integrationID: "cursor" },
    { ...cursor, active: true, integrationID: "unrelated" },
  ];
  const snapshot = activeLoginsFrom(rows);
  assert.ok(snapshot.cursor.error);
  assert.equal(snapshot["github-copilot"].value, copilot.value);
  assert.deepEqual(Object.keys(activeLoginsFrom(rows, ["github-copilot"])), ["github-copilot"]);
  let calls = 0;
  const result = await readActive(snapshot, undefined, ["openai", "cursor"], () => { calls++; });
  assert.equal(calls, 0);
  assert.equal(result.cursor.blocked, true);
  assert.deepEqual(result.openai, { disconnected: true });
  assert.equal(result.copilot, undefined);
});

test("a missing or unsupported login never sends a credential", async () => {
  let calls = 0;
  const fetch = () => { calls++; };
  for (const value of [
    { refresh: "fixture-refresh" },
    { access: "fixture", metadata: { apiEndpoint: "https://api.githubcopilot.com.example.org" } },
    { access: "fixture", enterpriseUrl: "https://example.org" },
    { access: "bad\nheader" },
  ]) {
    const result = await readActive({
      "github-copilot": credential(value),
      openai: credential({ type: "api", access: "fixture", accountId: "sample-account" }),
      cursor: credential({ access: cursorToken({ sub: "subject", exp: 1 }) }),
    }, undefined, undefined, fetch);
    for (const card of Object.values(result)) assert.equal(card.blocked, true);
  }
  assert.equal(calls, 0);
});

test("parallel reads use fixed destinations, isolated headers and limited output", async () => {
  const requests = new Map();
  const fetch = async (url, init) => {
    requests.set(url, init);
    if (url.startsWith("https://chatgpt.com/")) return Response.json({ ...limits, account_id: "sample-account" });
    if (url.startsWith("https://cursor.com/")) return Response.json(usage);
    return Response.json({ login: "sample-upstream", ...premium({ entitlement: 40, remaining: 0, percent_remaining: 0 }) });
  };
  const updates = new Map();
  const result = await readActive({ "github-copilot": copilot, cursor, openai },
    (key, card) => updates.set(key, card), undefined, fetch);
  assert.equal(requests.size, 3);
  for (const init of requests.values()) {
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.body, undefined);
  }
  const gh = requests.get("https://api.github.com/copilot_internal/user").headers;
  const ai = requests.get("https://chatgpt.com/backend-api/wham/usage").headers;
  const cu = requests.get("https://cursor.com/api/usage-summary?teamId=42").headers;
  assert.equal(gh.Authorization, "token fixture-copilot");
  assert.equal(ai.Authorization, "Bearer fixture-chat");
  assert.equal(ai["ChatGPT-Account-Id"], "sample-account");
  assert.equal(decodeURIComponent(cu.Cookie), `WorkosCursorSessionToken=test-user::${cursor.value.access}`);
  assert.equal(cu.Authorization, undefined);
  assert.equal(gh.Cookie, undefined);
  assert.equal(ai.Cookie, undefined);
  assert.equal(result.copilot.percentText, "0.00%");
  assert.equal(result.cursor.unit, "USD");
  assert.equal(result.openai.percentText, "68.00%");
  assert.deepEqual(Object.fromEntries(updates), result);
  assert.doesNotMatch(JSON.stringify(result), /sample-|fixture-|test-user|head\./);
});

test("errors, rate limits and wrong accounts never echo upstream text or trigger extra requests", async () => {
  for (const status of [401, 403, 429, 503]) {
    let calls = 0;
    const result = await readActive({ openai }, undefined, ["openai"], async () => {
      calls++;
      return new Response("private details", { status });
    });
    assert.equal(calls, status === 503 ? 2 : 1);
    assert.equal(Boolean(result.openai.blocked), status === 401 || status === 403);
    assert.equal(result.openai.percent, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private|fixture/);
  }
  const wrong = await readActive({ openai }, undefined, ["openai"],
    async () => Response.json({ ...limits, account_id: "wrong" }));
  assert.equal(wrong.openai.blocked, true);
  assert.equal(wrong.openai.percent, undefined);
  const noNetwork = await readActive({ openai }, undefined, ["openai"], async () => {
    throw new Error("private exception details");
  });
  assert.equal(noNetwork.openai.error, "Network error");
});

test("account identity ignores optional context while reading scopes track the actual dashboard query", async () => {
  const key = async (teamID, sub = "issuer|test-user", iat = 1) => {
    const login = credential({ access: cursorToken({ sub,iat }), metadata: { teamID } });
    const original=structuredClone(login.value);
    const result = await readActive({ cursor: login }, undefined, ["cursor"], async () => Response.json(usage));
    assert.deepEqual(login.value,original);
    return result.cursor;
  };
  const first = await key(42);
  assert.ok(first.accountKey && first.scopeKey);
  assert.equal(first.accountKey, (await key("42")).accountKey);
  assert.equal(first.scopeKey, (await key("42")).scopeKey);
  for (const team of [43, undefined]) {
    const next = await key(team);
    assert.equal(first.accountKey, next.accountKey);
    assert.notEqual(first.scopeKey, next.scopeKey);
  }
  assert.notEqual(first.accountKey, (await key(42, "another-issuer|test-user")).accountKey);
  assert.notEqual(first.accountKey, (await key(42, "issuer|test-user", 2)).accountKey);
  assert.equal(cursorSubject(cursor.value),'issuer|test-user');
});

test("Copilot distinguishes an empty snapshot from real zero, retries once and prefers exact reset times", async () => {
  const invalid = premium({ entitlement: 10, quota_remaining: 0, percent_remaining: 100 });
  assert.ok(interpretCopilot(invalid).error);
  const valid = {
    ...premium({ entitlement: 10, remaining: 3, percent_remaining: "30" }),
    quota_reset_date: "2030-01-01", quota_reset_date_utc: "2030-01-01T03:00:00Z",
  };
  let calls = 0;
  const result = await readActive({ "github-copilot": copilot }, undefined, ["copilot"],
    async () => Response.json(calls++ ? valid : invalid));
  assert.equal(calls, 2);
  assert.equal(result.copilot.used, 7);
  assert.equal(result.copilot.resetMs, Date.parse(valid.quota_reset_date_utc));
  assert.equal(sidebarReading(interpretCopilot(premium({ unlimited: true }))).percentText, "∞");
  for (const percent_remaining of ["", null, false, [], -1, 101, NaN]) {
    assert.ok(interpretCopilot(premium({ percent_remaining })).error);
  }
});

test("Cursor displays personal cents as dollars, never team or disabled allowances", () => {
  const r = interpretCursor(usage);
  assert.equal(r.used, 37.75);
  assert.equal(r.total, 50);
  assert.equal(r.remaining, 12.25);
  assert.equal(r.percent, 24.5);
  assert.equal(interpretCursor({ isUnlimited: true }).unlimited, true);
  assert.ok(interpretCursor({ teamUsage: usage.individualUsage }).error);
  for (const invalid of [{ enabled: false }, { remaining: -1 }, { limit: 0 }, { remaining: 6000 }]) {
    assert.ok(interpretCursor({ individualUsage: { overall: { ...usage.individualUsage.overall, ...invalid } } }).error);
  }
});

test("Grok Build reads the personal plan before overall, including replies without remaining cents", () => {
  const plan = { enabled: true, used: 500, limit: 2000, totalPercentUsed: 25 };
  const read = value => interpretCursor({ individualUsage: { plan: value } });
  const expected = { unlimited: false, percent: 75, reset: null, total: 20, used: 5, remaining: 15 };
  assert.deepEqual(read(plan), expected);
  assert.deepEqual(read({ used: 500, limit: 2000 }), expected);
  assert.deepEqual(interpretCursor({ individualUsage: { ...usage.individualUsage, plan } }), expected);
  assert.deepEqual(interpretCursor({ individualUsage: { ...usage.individualUsage, plan: { ...plan, enabled: false } } }), interpretCursor(usage));
  assert.deepEqual(read({ totalPercentUsed: 35 }), { unlimited: false, percent: 65, reset: null, total: null, used: null, remaining: null });
  assert.equal(read({ ...plan, totalPercentUsed: 30 }).percent, 70);
  for (const invalid of [{ enabled: false }, { used: -1 }, { limit: 0 }, { remaining: -1 }, { totalPercentUsed: -1 }, { used: true }]) {
    assert.ok(read({ ...plan, ...invalid }).error);
  }
  assert.ok(interpretCursor({ teamUsage: { plan }, individualUsage: { onDemand: plan } }).error);
});

test("Cursor configured team header overrides credential team metadata", async () => {
  const urls = [];
  const fetch = async url => { urls.push(String(url)); return Response.json(usage); };
  const read = login => readActive({ cursor: login }, undefined, ["cursor"], fetch);
  await read({ ...cursor, teamId: "887766" });
  assert.equal(urls.at(-1), "https://cursor.com/api/usage-summary?teamId=887766");
  await read({ ...cursor, teamId: 777 });
  assert.equal(urls.at(-1), "https://cursor.com/api/usage-summary?teamId=777");
  await read({ ...cursor, teamId: "2147483647" });
  assert.equal(urls.at(-1), "https://cursor.com/api/usage-summary?teamId=2147483647");
  await read({ ...cursor, teamId: "2147483648" });
  assert.equal(urls.at(-1), "https://cursor.com/api/usage-summary?teamId=42");
  await read({ ...cursor, teamId: "bad team" });
  assert.equal(urls.at(-1), "https://cursor.com/api/usage-summary?teamId=42");
  await read({ ...cursor, teamId: "" });
  assert.equal(urls.at(-1), "https://cursor.com/api/usage-summary?teamId=42");
  const noMetadata = await read({
    ...cursor, teamId: "bad team", value: { ...cursor.value, metadata: undefined },
  });
  assert.equal(urls.at(-1), "https://cursor.com/api/usage-summary");
  assert.notEqual(noMetadata.cursor.blocked, true);
  const invalidBoth = await read({
    ...cursor, teamId: "bad team", value: { ...cursor.value, metadata: { teamID: "bad team" } },
  });
  assert.equal(invalidBoth.cursor.blocked, true);
  const before = urls.length;
  const missing = await read({ ...cursor, teamId: "887766", value: { type: "oauth", access: cursorToken({}) } });
  assert.equal(missing.cursor.blocked, true);
  assert.equal(urls.length, before);
});

test("a configured scope denial clears the allowance without disabling a working credential", async () => {
  const read = async status => (await readActive({ cursor: { ...cursor, teamId: "345" } },
    undefined, ["cursor"], async () => new Response("", { status }))).cursor;
  const denied = await read(403);
  assert.match(denied.error, /403/);
  assert.equal(denied.accountKey, undefined);
  assert.equal(denied.blocked, undefined);
  const expired = await read(401);
  assert.equal(expired.blocked, true);
  assert.equal(expired.expired, true);
});

test("Codex windows keep independent reset times, the stricter limit determines the summary", () => {
  const now = Date.UTC(2030, 0, 1);
  const r = sidebarReading(interpretOpenai({ rate_limit: {
    primary_window: { used_percent: 90, limit_window_seconds: 18000, reset_after_seconds: 1200 },
    secondary_window: { used_percent: 99, limit_window_seconds: 604800, reset_at: now / 1000 + 8000 },
  } }, now));
  assert.deepEqual(r.windows.map(w => [w.period, w.tone, w.resetMs]), [
    ["5h", "warning", now + 1_200_000], ["7d", "danger", now + 8_000_000],
  ]);
  assert.equal(r.percentText, "1.00%");
  assert.equal(r.resetMs, now + 8_000_000);
  assert.ok(interpretOpenai({ credits: { balance: 100 } }).error);
  assert.ok(interpretOpenai({ rate_limit: { primary_window: { used_percent: "0" } } }).error);
});
