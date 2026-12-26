// RPC contract between the quota-sidebar server part and its terminal and desktop views.
// Plain JSON Schema keeps it free of package imports; the desktop part calls it by id.
// Failures come back as { ok: false, error } so every client shows the same text.
const OBJECT = { type: "object" };
const method = { input: OBJECT, output: OBJECT };

export const QUOTA_RPC = {
  id: "quota",
  methods: {
    // A view registers interest. {inspect:true} only reports loaded capabilities.
    view: method,
    refresh: method,
    // { provider: "copilot" | "cursor" | "openai", force? }: the account list, filled in by `accounts` events.
    accounts: method,
    // { provider, id }: activate a previously listed account.
    select: method,
    // Actions depend on row capabilities (rename, pause/resume and managed fields).
    // A successful answer carries the saved account list as `list`.
    edit: method,
    // Begin with an optional opaque row handle; complete or cancel with its
    // ticket. The account store handles same-user renewal and full-login sync.
    signIn: method,
    // {provider,stage:"prepare",id} then {provider,stage:"confirm"|"cancel",ticket}.
    // Managed removal covers all synchronized devices. Local removal grants a single native disconnect.
    // Confirm also requires confirmed:true. A sign-in ticket is never accepted here.
    remove: method,
  },
  events: {
    updated: { schema: OBJECT },
    accounts: { schema: OBJECT },
  },
};

export default QUOTA_RPC;
