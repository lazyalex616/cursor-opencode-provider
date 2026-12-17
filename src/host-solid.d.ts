/**
 * The OpenCode 2.x TUI provides its own `solid-js` instance so reactivity
 * reaches its renderer. These are the primitives the usage display needs.
 */

declare module "solid-js" {
  export type Accessor<T> = () => T
  export function createSignal<T>(value: T): [Accessor<T>, (value: T) => T]
  export function createMemo<T>(compute: () => T): Accessor<T>
}
