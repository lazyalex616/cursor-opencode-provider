import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import type { CursorSession } from "./session.js"
import { strictVideoTool } from "./strict-video.js"
import { trace, traceToolList } from "./debug.js"
import { rememberBounded } from "./values.js"
import { CursorLocalCancellationError } from "./errors.js"
import { getFrozenRequestContext, getOrBuildRequestContext } from "./context/frozen.js"
import { workspaceRootFromRequestContext } from "./context/env.js"
import type { OpencodeJson } from "./context/rules.js"
import { isCursorImageSaveTool } from "./image-save-tool.js"
import { CURSOR_IMAGE_SAVE_TOOL } from "./protocol/generate-image.js"
import { isArtifactSaver } from "./native-output.js"
import { notPermittedThisTurnReason } from "./protocol/session-edits.js"
import { advertisedToolName, advertisedToolNamesFromDescriptors } from "./protocol/tool-call-bridge.js"
import {
  buildCustomWebToolAliases, extractHostSubagentCatalog, hostToolDialectFromTools,
  toolsToDescriptors, type OpencodeToolDef,
} from "./protocol/tools.js"

export const MAX_TURN_STATE_SESSIONS = 256
const catalogs = new Map<string, OpencodeToolDef[]>()

function rememberToolCatalog(key: string, tools: OpencodeToolDef[]): void {
  rememberBounded(catalogs, key, structuredClone(tools), MAX_TURN_STATE_SESSIONS)
}

export function restoreTurnToolCatalog(key: string, tools: OpencodeToolDef[]): void {
  if (key && tools.length) rememberToolCatalog(key, tools)
}

export function snapshotToolCatalog(key: string | undefined): OpencodeToolDef[] {
  return key ? structuredClone(catalogs.get(key) ?? []) : []
}

export function forgetToolCatalog(key: string): void { catalogs.delete(key) }
export function resetToolCatalogsForTests(): void { catalogs.clear() }

export function modelToolAliases(tools: OpencodeToolDef[], servers?: readonly string[], epoch?: readonly OpencodeToolDef[]) {
  return buildCustomWebToolAliases(tools.filter(tool => !isCursorImageSaveTool(tool.name, tool.description)
    && !isArtifactSaver(tool.name, tool.description)), servers, epoch)
}

/** The epoch contributes order only. Even an identically named replacement
 * must bring its own description, schema and private-tool identity. */
export function currentDefinitions(epoch: OpencodeToolDef[], incoming: OpencodeToolDef[], allow: boolean,
  choice: LanguageModelV3CallOptions["toolChoice"]): OpencodeToolDef[] {
  if (!allow) return []
  const current = new Map(incoming.map(tool => [tool.name, tool]))
  const ordered: OpencodeToolDef[] = []
  for (const { name } of epoch) {
    const tool = current.get(name)
    if (!tool || (choice?.type === "tool" && choice.toolName !== name)) continue
    ordered.push(tool)
    current.delete(name)
  }
  return structuredClone(ordered)
}

/** One per-pass view for discovery, aliases, native bridges and validation.
 * Older in-memory sessions can have only descriptors and a permission set. */
export function turnAccess(session: CursorSession) {
  const allowed = (name: string) => session.allowTools && (session.permittedToolNames?.has(name) ?? true)
  const current = session.currentTools?.filter(tool => allowed(tool.name))
  const live = current && modelToolAliases(current, session.knownMcpServers, session.toolCatalog)
  const aliases = live?.aliases ?? session.toolAliases
  const all = live ? toolsToDescriptors(live.advertisedTools, "opencode", session.knownMcpServers) : session.toolDescriptors
  const routes = new Map<string, string>()
  const qualified = new Map<string, string>()
  const legacy = new Map<string, string>()
  const definitions = new Map((current ?? session.toolCatalog ?? []).map(t => [t.name, t]))
  const descriptors = all.filter((descriptor, index) => {
    const wire = advertisedToolName(descriptor)
    if (!wire) return false
    const alias = String(descriptor.tool_name)
    const original = live ? live.advertisedTools[index]!.sourceName ?? wire : aliases?.get(alias) ?? wire
    if (!allowed(original)) return false
    routes.set(wire, original)
    const provider = descriptor.provider_identifier ?? "opencode"
    qualified.set(JSON.stringify([provider, alias]), original)
    if (provider !== "opencode") legacy.set(JSON.stringify([provider, wire]), original)
    return true
  })
  const hostNames = new Set(routes.values())
  const saver = [...definitions.values()].find(t => isCursorImageSaveTool(t.name, t.description))
  const artifactSaver = [...definitions.values()].some(t => allowed(t.name) && isArtifactSaver(t.name, t.description))
  // Retired names inform refusal wording only. Never use them to authorize.
  const epoch = new Set(session.toolCatalog?.map(t => t.name))
  for (const name of advertisedToolNamesFromDescriptors(session.toolDescriptors)) epoch.add(name)
  const hadSaver = session.toolCatalog?.some(t => isCursorImageSaveTool(t.name, t.description))
  const names = [...routes.keys()]
  // An exact bare name wins. Never reinterpret a revoked bare name as
  // another tool's legacy flattened id, even if that shorter tool is live.
  function lookup(server: string, bare: string) {
    const key = JSON.stringify([server, bare])
    const exact = qualified.get(key)
    if (exact) return exact
    const full = `${server}_${bare}`
    // Keep a revoked identity for display and subsequent rejection only.
    if (server !== "opencode" && epoch.has(full) && !hostNames.has(full)) return full
    return legacy.get(key)
  }
  // Include the held catalog so revoking one of two colliding names cannot
  // silently route an older combined call to its remaining namesake.
  lookup.combined = (name: string, provider?: string): string | null | undefined => {
    const matches = new Map<string, string>()
    let known = false
    for (const catalog of [session.toolDescriptors, descriptors]) {
      for (const descriptor of catalog) {
        if (descriptor.name !== name || typeof descriptor.tool_name !== "string") continue
        known = true
        const server = String(descriptor.provider_identifier ?? "opencode")
        if (!provider || provider === server) matches.set(server, descriptor.tool_name)
      }
    }
    if (!known) return undefined
    if (matches.size !== 1) return null
    const [server, bare] = matches.entries().next().value!
    return lookup(server, bare) ?? null
  }
  function refusal(name: string): string | undefined {
    if (hostNames.has(name)) return
    if (epoch.has(name) && session.permittedToolNames && !session.permittedToolNames.has(name)) {
      return notPermittedThisTurnReason(name, hostNames)
    }
    return `OpenCode tool '${name}' is unavailable for the current agent. ` +
      `Available tools: ${names.join(", ") || "none"}. Continue using only available tools; do not retry '${name}'.`
  }
  function resolve(name: string, mcp: unknown): string | undefined {
    const request = mcp as { provider_identifier?: string; tool_name?: string } | undefined
    const server = request?.provider_identifier
    if (server && request.tool_name) {
      const exact = lookup(server, request.tool_name)
      if (exact) return exact
      if (routes.has(name) || hostNames.has(name)) return
    }
    return routes.get(name) ?? name
  }
  return { descriptors, definitions, hostNames, names, lookup, resolve, refusal, saver, artifactSaver,
    saverDenied: hadSaver && session.permittedToolNames && !session.permittedToolNames.has(CURSOR_IMAGE_SAVE_TOOL) }
}

export function turnSubagents(current: OpencodeToolDef[], context: CursorSession["requestContext"]) {
  const catalog = extractHostSubagentCatalog(current)
  if (catalog.complete || !Array.isArray(context.custom_subagents)) return catalog
  const agents = new Map(catalog.agents.map(agent => [agent.name, agent]))
  for (const agent of context.custom_subagents) {
    if (!agent || typeof agent !== "object") continue
    const { name, description } = agent as Record<string, unknown>
    if (typeof name === "string" && name && !agents.has(name)) {
      agents.set(name, { name, ...(typeof description === "string" ? { description } : {}) })
    }
  }
  return { ...catalog, agents: [...agents.values()] }
}

/**
 * Grow the held Run's advertised + permitted catalog from this `doStream`
 * call. Continuation skips `startSession`, so without this, exec #36 and
 * permission keep the freeze from Run open. MCP server ids stay those of the
 * Run's one merged-config load (`startSession`); a tool that connects later
 * still gets its identity from that set.
 */
export async function refreshHeldSessionToolCatalog(
  session: CursorSession,
  callOptions: LanguageModelV3CallOptions,
): Promise<void> {
  const sessionKey = session.openCodeSessionId
  const previousAdvertised = session.toolDescriptors.length
  const incomingTools = extractTools(callOptions)
  const toolState = await resolveTurnToolState({
    sessionKey,
    incomingTools,
    toolChoice: callOptions.toolChoice,
    isCompaction: false,
    abortSignal: callOptions.abortSignal,
  })
  // A standalone caller has no host session key for the process catalog cache.
  // Its held Run still owns an epoch: keep its prefix and append new names.
  const advertisedTools = sessionKey ? toolState.advertisedTools : mergeCatalog(session.toolCatalog ?? [], incomingTools)
  const knownMcpServers = session.knownMcpServers ?? []
  const webToolAliases = modelToolAliases(advertisedTools, knownMcpServers)
  const cursorTools = webToolAliases.advertisedTools
  const strict = session.strictVideoTurn
  const current = currentDefinitions(advertisedTools, incomingTools, toolState.allowTools, callOptions.toolChoice)
    .filter(tool => !strict || strictVideoTool(strict, tool.name, tool.description))
  session.toolCatalog = sessionKey ? snapshotToolCatalog(sessionKey) : structuredClone(advertisedTools)
  session.toolDescriptors = toolsToDescriptors(cursorTools, "opencode", knownMcpServers)
  session.currentTools = current
  session.toolAliases = modelToolAliases(current, knownMcpServers, session.toolCatalog).aliases
  session.hostToolDialect = hostToolDialectFromTools(current, session.hostToolDialect)
  session.subagentCatalog = turnSubagents(current, session.requestContext)
  session.allowTools = toolState.allowTools && (!strict || current.length > 0)
  session.permittedToolNames = new Set(current.map(tool => tool.name))
  // The live Run already sent RequestContext; do not rewrite it. Grow the
  // conversation overlay so the next user-turn Run reuses those bytes instead
  // of rebuilding when MCP tools appeared on a continuation.
  const conversationId = session.conversationId
  const workspaceRoot = workspaceRootFromRequestContext(session.requestContext)
  if (
    conversationId
    && workspaceRoot
    && cursorTools.length > previousAdvertised
    && getFrozenRequestContext(conversationId)
  ) {
    const mergedConfig = {
      ...session.configuredPlugins,
      mcp: Object.fromEntries((session.knownMcpServers ?? []).map((id) => [id, {}])),
    } as OpencodeJson
    await getOrBuildRequestContext(conversationId, {
      workspaceRoot,
      tools: cursorTools,
      conversationId,
      mergedConfig,
      sessionID: sessionKey,
    })
    trace(
      `request_context: held-run overlay grown conversationId=${conversationId} ` +
        `tools=${previousAdvertised}→${cursorTools.length}`,
    )
  }
}

/** Exported for tests. */
export function extractTools(callOptions: LanguageModelV3CallOptions): OpencodeToolDef[] {
  const tools = callOptions.tools
  if (!tools || tools.length === 0) {
    trace("extractTools: callOptions.tools empty/missing")
    return []
  }
  const out: OpencodeToolDef[] = []
  for (const t of tools) {
    // LanguageModelV3FunctionTool always has type:"function". Be defensive in
    // case a middleware strips it or passes schema as parameters/schema.
    const any = t as {
      type?: string
      name?: string
      description?: string
      inputSchema?: unknown
      parameters?: unknown
      schema?: unknown
    }
    const schema = any.inputSchema ?? any.parameters ?? any.schema
    if (any.type === "function" || (any.name && schema !== undefined)) {
      if (!any.name) continue
      out.push({ name: any.name, description: any.description, inputSchema: schema })
    }
  }
  traceToolList(tools.length, out)
  return out
}

/** Preserve every existing definition and sort only newcomers by UTF-16 name. */
function mergeCatalog(epoch: OpencodeToolDef[], incoming: OpencodeToolDef[]): OpencodeToolDef[] {
  const known = new Set(epoch.map(tool => tool.name))
  const added = incoming.filter(tool => !known.has(tool.name)).map(tool => ({ ...tool }))
  added.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  return added.length ? [...epoch, ...added] : epoch
}

/** Exported for tests — false for compaction/summary (no tools) and toolChoice none. */
export function computeAllowTools(
  toolCount: number,
  toolChoice: LanguageModelV3CallOptions["toolChoice"] | undefined,
): boolean {
  return toolCount > 0 && toolChoice?.type !== "none"
}

export async function resolveTurnToolState(input: {
  sessionKey?: string
  incomingTools: OpencodeToolDef[]
  toolChoice?: LanguageModelV3CallOptions["toolChoice"]
  isCompaction: boolean
  /** A `session.generate` call: keep the frozen advertisement without changing the catalog or allowing exec. */
  readOnly?: boolean
  abortSignal?: AbortSignal
}): Promise<{ advertisedTools: OpencodeToolDef[]; allowTools: boolean }> {
  const { sessionKey, incomingTools, isCompaction, readOnly = false } = input

  // Advertisement and permission are deliberately independent.
  //
  // When the host sends a nonempty catalog, advertisement must stay
  // byte-stable across every Run of that sticky conversation or the
  // RequestContext changes shape and Cursor's prompt cache goes cold.
  //
  // OpenCode V1 *does* shrink the catalog on plan (edit denied → tools dropped
  // in request.ts resolveTools). Copying that into Cursor RequestContext costs
  // the whole tools prefix. Prefer: keep the epoch's fullest catalog for
  // advertisement; compute allowTools from what actually arrived this turn.
  // New tool names (MCP connect) append at the tail without rewriting
  // descriptors already frozen. Equal name-sets and host shrinks keep the
  // frozen advertisement and its order — schema/description churn must not
  // retokenize tools, and inserting a name that sorts earlier than `z` must
  // not reshuffle the prefix.
  //
  // A host-empty tool list is a lifecycle turn (OpenCode 1.x/2.0 title, and
  // OpenCode 1.x compaction/summary), not a smaller sticky catalog. Advertise
  // [] to Cursor — matching the host — so the model is not tempted to call
  // tools on an ephemeral conversation_id. OpenCode 2.0 compaction still
  // sends a nonempty catalog; that path keeps epoch advertisement above and
  // refuses execution via isCompaction. Permission stays allowTools=false
  // whenever incoming tools are empty (or compaction), so bridged
  // interactions still cannot mutate mode/files on those turns.
  //
  // A host-empty Run has its own empty advertisement and needs no sibling
  // catalog. Waiting here would stall standalone no-tool calls and serialized
  // title generation before the first normal turn.
  if (input.abortSignal?.aborted) {
    throw new CursorLocalCancellationError("Cursor tool-catalog wait cancelled")
  }
  const advertisedTools = incomingTools.length ? mergeCatalog(sessionKey ? catalogs.get(sessionKey) ?? [] : [], incomingTools) : []
  if (sessionKey && incomingTools.length && !readOnly) rememberToolCatalog(sessionKey, advertisedTools)
  return {
    advertisedTools,
    allowTools: !isCompaction && !readOnly && computeAllowTools(incomingTools.length, input.toolChoice),
  }
}
