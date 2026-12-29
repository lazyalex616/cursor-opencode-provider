import { createSdk } from "./plugin-core.js"
import plugin from "./plugin-opencode2.js"
import type { CursorContinuationOptions } from "./session.js"
import type { HostToolDialect } from "./protocol/tools.js"
import type { AccessTokenProvider } from "./auth-renewal.js"
import type { NativeMediaOptions } from "./native-media.js"

export type CursorRetryOptions = {
  /** Optional total attempt ceiling (including the initial request), across host retries. */
  maxAttempts?: number
  /** Initial full-jitter backoff ceiling. Default: 500ms. */
  baseDelayMs?: number
  /** Exponential backoff ceiling. Default: 8000ms. */
  maxDelayMs?: number
}

export type CreateCursorOptions = {
  name: string
  /**
   * Current Cursor access token, asked for every time a Run opens. Takes
   * precedence over `accessToken` and `apiKey`; hosts use it to renew the
   * login without exposing a secret in serializable options. `forceRefresh`
   * is set once after Cursor rejected the previous token.
   */
  getAccessToken?: AccessTokenProvider
  /** The catalog the host actually published for this Location. Standalone SDK clients use the disk cache. */
  getPublishedModels?: () => readonly import("./models.js").ModelInfo[] | undefined
  /** Access token sent as-is (no renewal). Used when `getAccessToken` is absent. */
  accessToken?: string
  /** Raw `crsr_` or `grok_` API key, exchanged and renewed. Used only when neither of the above is given. */
  apiKey?: string
  /** API base for auth, model discovery, and GetServerConfig. */
  apiBaseURL?: string
  /** Explicit Cursor agent Run host override. */
  agentBaseURL?: string
  /** @deprecated Use agentBaseURL. Kept as the legacy agent Run host override. */
  baseURL?: string
  headers?: Record<string, string>
  /** Opt in to telemetry on the GetServerConfig endpoint lookup. Defaults to false. */
  telemetryEnabled?: boolean
  /** Also save Cursor's automatic copies of input images in cache assets. Off by default. */
  copyInputImages?: boolean
  /**
   * Grok Build attachment and output capabilities for this factory. Off when
   * absent here; the OpenCode 2 plugin passes its defaults (`DEFAULT_NATIVE_MEDIA`).
   */
  nativeMedia?: NativeMediaOptions
  /** Reports each conversation a Run opens, so a one-off caller can release its bytes afterwards. */
  onConversation?: (conversationId: string) => void
  /** Read-only native background Task status, bound by the host adapter. */
  readChildTask?: import("./session.js").CursorSession["readChildTask"]
  /** Map a native child request to an available OpenCode model reference. */
  resolveChildModel?: import("./session.js").CursorSession["resolveChildModel"]
  /** OpenCode project / worktree directory for request_context collectors. */
  workspaceRoot?: string
  /**
   * Host cache root for Cursor project metadata + model/version caches.
   * Prefer the host's Path.cache (Effect v2) when available; otherwise the
   * provider resolves the native OpenCode cache dir, or an injected host path bridge.
   */
  cacheDir?: string
  /** Held-stream policy. Defaults: heartbeat 5s, semantic idle 120s, tool inactivity 10m. */
  continuation?: CursorContinuationOptions
  /** Run retry policy. Defaults: 10 transport / 3 server retries, 500ms base, 8000ms delay cap. */
  retry?: CursorRetryOptions
  /** Fallback host dialect when schemas are omitted or ambiguous. Default: OpenCode 2. */
  defaultDialect?: HostToolDialect
}

export function createCursor(options: CreateCursorOptions) {
  return createSdk(options)
}

export type { CursorContinuationOptions, CursorContinuationPolicy } from "./session.js"

// The root serves two OpenCode 2 roles: the AI SDK package (`createCursor`)
// and, as its default export, the same `{ id, setup }` plugin as `./server`,
// so a bare package spec also loads the plugin. Other runtime APIs stay on
// subpaths such as "opencode-grokbuild-provider/errors".
export default plugin
