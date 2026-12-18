/**
 * OpenCode's own plan file per session, recorded while the session runs under
 * the `plan` agent. CreatePlan records the plan there so the `plan_exit` review
 * reads exactly the file the user approves.
 */

import { rememberBounded } from "./values.js"

/** Session → its plan file, or `null` when the host defines none for it. */
const hostPlanFiles = new Map<string, string | null>()
const MAX_HOST_PLAN_FILES = 256

export function hostPlanFileFor(sessionID: string | undefined): string | undefined {
  const key = sessionID?.trim()
  return (key ? hostPlanFiles.get(key) : undefined) ?? undefined
}

/**
 * Record a session's plan file. `null` records that the host defines none, so
 * it is not looked up again; `undefined` forgets it, so the next request retries.
 */
export function setHostPlanFile(sessionID: string, file: string | null | undefined): void {
  const key = sessionID.trim()
  if (!key) return
  if (file === undefined || file === "") hostPlanFiles.delete(key)
  else rememberBounded(hostPlanFiles, key, file, MAX_HOST_PLAN_FILES)
}

export function resetHostPlanFilesForTests(): void {
  hostPlanFiles.clear()
}
