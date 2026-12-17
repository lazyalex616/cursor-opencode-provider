/** The TUI tests read signals and memos on demand. */
export const solidJsStub = {
  createSignal: <T>(value: T) => {
    let current = value
    return [() => current, (next: T) => (current = next)]
  },
  createMemo: <T>(compute: () => T) => compute,
}
