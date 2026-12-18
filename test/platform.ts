/**
 * Platform guards for tests. Linux and macOS run every guarded test and
 * assertion unchanged; only Windows leaves something out.
 */

/**
 * True on Windows, where a test of a POSIX-only feature is skipped:
 * `test.skipIf(posixOnly)(...)`. These features have no Windows form by
 * design: the bash/sh review, eval and live harness scripts and the python3
 * fixtures they drive (signals, process groups, FIFOs, `fcntl`), POSIX shell
 * wrappers, `ps`-based PID-reuse detection (`pidReusedSince` trusts the PID on
 * Windows), and managed background terminals (`createManagedTerminal` refuses
 * win32; OpenCode 2 on Windows runs commands in its native shell). A test that
 * only assumed POSIX paths, binaries or permission bits is made portable
 * instead of skipped.
 */
export const posixOnly = process.platform === "win32"

/**
 * Whether files carry POSIX permission bits. Windows reports `0o666` (or
 * `0o444` read-only) for every file, so `mode & 0o777` assertions hold only
 * where this is true; the rest of such a test still runs on Windows.
 */
export const posixModes = process.platform !== "win32"

/** Characters Windows refuses in a file name: `<>:"|?*` and control characters. */
const WINDOWS_FORBIDDEN_NAME = /[<>:"|?*\u0000-\u001f]/

/**
 * Whether this platform's file system can hold `name`. Use it to drop only the
 * parameter cases Windows cannot create; POSIX keeps every case.
 */
export function canCreateFileName(name: string): boolean {
  return process.platform !== "win32" || !WINDOWS_FORBIDDEN_NAME.test(name)
}
