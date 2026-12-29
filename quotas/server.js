import { createQuotaPlugin } from "./service.mjs";
import { createAccounts } from "./lib/accounts.mjs";
import * as providers from "./lib/providers.mjs";

const integrations = { copilot: "github-copilot", cursor: "cursor", openai: "openai" };

// The host is the sole source of connections. Neither clients nor plugin options
// can pass a credential, file path, account ID or service URL to the reader.
async function logins(ctx, keys, accounts) {
  const result = Object.create(null);
  const api = ctx.integration.connection;
  const teamId = keys.includes("cursor") ? await providers.cursorTeamId(ctx) : undefined;
  await Promise.all(keys.map(async key => {
    const id = integrations[key];
    try {
      const connection = await api.active(id);
      if (connection?.type !== "credential" || connection.method !== "oauth" || connection.experimental?.identity) return;
      if (connection.status?.status === "needs_auth") {
        result[id] = { error: true };
        return;
      }
      const value = await api.resolve(connection);
      if (!value || value.type !== "oauth" || !value.access) {
        result[id] = { error: true };
        return;
      }
      const displayName = await accounts.displayName(key, connection);
      result[id] = { id: connection.id, displayName, value, ...(key === "cursor" && teamId ? { teamId } : {}) };
    } catch {
      result[id] = { error: true };
    }
  }));
  return result;
}

export default createQuotaPlugin({
  id: "opencode-grokbuild-provider/quotas/v1",
  independent: true,
  localAccounts: true,
  logins,
  makeAccounts: createAccounts,
  readers: () => providers,
  display: (reading, login) => ({ ...reading, displayName: login?.displayName || "" }),
});
