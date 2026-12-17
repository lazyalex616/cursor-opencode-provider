import { realpathSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CURSOR_API_HOST, CURSOR_PROVIDER_ID, CURSOR_WEBSITE_HOST } from "./shared.js"
import { createCursorLanguageModel } from "./language-model.js"
import { CURSOR_AISDK_PACKAGE } from "./opencode2/catalog.js"
import { PACKAGE_NAME } from "./package-identity.js"
import type { CreateCursorOptions } from "./index.js"

/**
 * Runtime-agnostic pieces shared by every plugin surface:
 *   • classic Hooks plugin      (`plugin.ts`)
 *   • OpenCode 1.18 v2 plugin   (`plugin-v2.ts`)
 *   • OpenCode 2.0 beta plugin  (`plugin-opencode2.ts`)
 *
 * Nothing here may import a host plugin API — the 1.18 and 2.0 APIs are
 * source-incompatible, so anything host-shaped belongs in the entrypoint.
 */

/** Minimal AI SDK provider surface OpenCode expects from an `aisdk` package. */
export type CursorSdk = {
  languageModel(modelId: string): ReturnType<typeof createCursorLanguageModel>
}

export function createSdk(options: CreateCursorOptions): CursorSdk {
  const providerId = options.name || CURSOR_PROVIDER_ID
  return {
    languageModel(modelId: string) {
      return createCursorLanguageModel(modelId, providerId, options)
    },
  }
}

/**
 * This build's root entry as the hosts name it: the 1.x classic config's
 * `npm` (the entry beside this module), its symlink-resolved form, and the
 * package the 2.x catalog publishes.
 */
export function ownEntryUrls(moduleUrl: string, published: string = CURSOR_AISDK_PACKAGE): Set<string> {
  const entry = new URL("./index.js", moduleUrl)
  const urls = new Set([entry.href, published.startsWith("aisdk:") ? published.slice("aisdk:".length) : published])
  try {
    urls.add(pathToFileURL(realpathSync(fileURLToPath(entry))).href)
  } catch {
    // Not built, or not on disk.
  }
  return urls
}

const OWN_ENTRIES = ownEntryUrls(import.meta.url)

/**
 * Whether an OpenCode `aisdk` package string refers to this provider.
 *
 * Matches on the provider id first (the common case once the catalog entry is
 * ours), then, with or without `aisdk:`, on this package's exact name,
 * optionally with a version, or on this build's own root entry. A package or
 * path that merely contains the name, such as a fork or the upstream package,
 * does not match.
 */
export function isCursorPackage(
  pkg: string,
  providerID: string,
  ownEntries: ReadonlySet<string> = OWN_ENTRIES,
): boolean {
  if (providerID === CURSOR_PROVIDER_ID) return true
  const spec = pkg.startsWith("aisdk:") ? pkg.slice("aisdk:".length) : pkg
  if (spec === PACKAGE_NAME) return true
  if (spec.startsWith(`${PACKAGE_NAME}@`) && /^[^/\\@\s]+$/.test(spec.slice(PACKAGE_NAME.length + 1))) return true
  return ownEntries.has(spec)
}

/** API base for auth, model discovery, and GetServerConfig. */
export function cursorApiBaseURL(): string {
  return process.env.CURSOR_API_BASE_URL ?? `https://${CURSOR_API_HOST}`
}

/** Cursor's website: browser login and the dashboard's usage summary. */
export function cursorWebsiteURL(): string {
  return process.env.CURSOR_WEBSITE_URL ?? `https://${CURSOR_WEBSITE_HOST}`
}

export function cursorGetServerConfigTelemetryEnabled(): boolean {
  return (
    process.env.CURSOR_GET_SERVER_CONFIG_TELEMETRY === "1" ||
    process.env.CURSOR_GET_SERVER_CONFIG_TELEMETRY === "true"
  )
}
