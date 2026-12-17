/**
 * This package's identity at runtime. Always resolve the local build.
 * The fork does not publish to npm or control registry copies of this name.
 *
 * The upstream package (`cursor-opencode-provider`) registers the same
 * provider id and the same OpenCode 2 plugin id; its process-wide state keys
 * stay its own, so a copy of it in the same process never shares, or
 * reshapes, this package's state.
 */

export const PACKAGE_NAME = "cursor-for-opencode"

/**
 * Key for state every copy of this package in the process shares (one per
 * OpenCode 2 Location, a reloaded plugin, the host's separate AI SDK import).
 */
export function sharedStateKey(name: string): symbol {
  return Symbol.for(`${PACKAGE_NAME}.${name}`)
}
