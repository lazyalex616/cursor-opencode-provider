import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { opencodeConfigDirOverride, opencodeConfigFileNames, opencodeGlobalConfigDirs, opencodeProjectConfigDirs } from "./paths.js"

export type OpencodeJson = {
  instructions?: string[]
  permission?: unknown
  plugin?: string[]
  plugins?: string[]
  mcp?: Record<string, unknown>
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

async function readJsonConfig(dir: string | undefined): Promise<OpencodeJson> {
  if (!dir) return {}
  for (const name of opencodeConfigFileNames()) {
    const file = path.join(dir, name)
    if (!(await exists(file))) continue
    try {
      const raw = await readFile(file, "utf-8")
      // Match strings first so comment markers inside URLs/plugin specifiers
      // survive. Remove comments before trailing commas (which may precede one).
      const uncommented = raw.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
        token => token.startsWith('"') ? token : " ")
      const stripped = uncommented.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g,
        token => token.startsWith('"') ? token : "")
      return normalizeConfig(JSON.parse(stripped))
    } catch {
      return {}
    }
  }
  return {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** A plugin entry is a spec string or OpenCode 2's `{ package, options }` form. */
function pluginSpec(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry || undefined
  const spec = isRecord(entry) ? entry.package : undefined
  return typeof spec === "string" && spec ? spec : undefined
}

function pluginSpecs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map(pluginSpec).filter((spec): spec is string => spec !== undefined)
}

/**
 * OpenCode 2 declares servers under `mcp.servers`; the older flat `mcp` map is
 * still read. Either way the result is keyed by server id.
 */
function mcpServers(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const reserved = (name: string) => (name === "servers" || name === "timeout")
    && !(isRecord(value[name]) && (value[name].type === "local" || value[name].type === "remote"))
  return {
    ...Object.fromEntries(Object.entries(value).filter(([name]) => !reserved(name))),
    ...(reserved("servers") && isRecord(value.servers) ? value.servers : {}),
  }
}

function normalizeConfig(value: unknown): OpencodeJson {
  if (!isRecord(value)) return {}
  const config = { ...value } as OpencodeJson & Record<string, unknown>
  const plugin = pluginSpecs(value.plugin)
  const plugins = pluginSpecs(value.plugins)
  const mcp = mcpServers(value.mcp)
  if (plugin) config.plugin = plugin; else delete config.plugin
  if (plugins) config.plugins = plugins; else delete config.plugins
  if (mcp) config.mcp = mcp; else delete config.mcp
  return config
}

/** Same truthy rule as OpenCode's Flag.OPENCODE_DISABLE_PROJECT_CONFIG. */
export function isProjectConfigDisabled(): boolean {
  const value = process.env.OPENCODE_DISABLE_PROJECT_CONFIG?.toLowerCase()
  return value === "true" || value === "1"
}

function mergeConfig(base: OpencodeJson, overlay: OpencodeJson): OpencodeJson {
  return {
    ...base,
    ...overlay,
    instructions: [...(base.instructions ?? []), ...(overlay.instructions ?? [])],
    // No dedupe: OpenCode applies plugin entries in order, so a repeat after an opt-out re-enables.
    plugin: [...(base.plugin ?? []), ...(overlay.plugin ?? [])],
    plugins: [...(base.plugins ?? []), ...(overlay.plugins ?? [])],
    mcp: { ...(base.mcp ?? {}), ...(overlay.mcp ?? {}) },
    permission: overlay.permission ?? base.permission,
  }
}

/**
 * Merged `opencode.json` / `opencode.jsonc` for MCP server ids, plugin lists,
 * and interaction guidance. Instruction file bodies are not collected here.
 */
export async function loadMergedConfig(workspaceRoot: string): Promise<OpencodeJson> {
  const { mcp } = await readJsonConfig(opencodeConfigDirOverride())
  const globalConfig = await readJsonConfig(opencodeGlobalConfigDirs()[0])
  if (isProjectConfigDisabled()) return mergeConfig(globalConfig, { mcp })

  // The bridge supplies native project config roots for an unchanged plugin:
  // The active host's project config directories are supplied by the path bridge; OpenCode defaults to .opencode.
  // Later roots have higher precedence, matching the host's native ordering.
  let projectConfig = await readJsonConfig(workspaceRoot)
  for (const configDir of opencodeProjectConfigDirs(workspaceRoot)) {
    projectConfig = mergeConfig(projectConfig, await readJsonConfig(configDir))
  }
  return mergeConfig(mergeConfig(globalConfig, projectConfig), { mcp })
}
