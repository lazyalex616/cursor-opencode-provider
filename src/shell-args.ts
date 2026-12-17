/** Single-quote one POSIX argument. The native Windows hook never wraps a command. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function deleteArgs(path: string | undefined): { command: string } {
  return { command: path ? `rm -f -- ${shellQuote(path)}` : "true" }
}
