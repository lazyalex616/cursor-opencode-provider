/**
 * The provider's only child processes. Every one runs without a shell, with
 * `windowsHide` and stdio pipes the child does not share with the host.
 *
 * On Windows a console program started by a process without a console (the
 * OpenCode 2.x background service) gets a new, visible console window unless
 * it is created hidden. Both runtimes create it with `CREATE_NO_WINDOW` only
 * when `windowsHide` is set and no stdio handle is inherited, so a child here
 * never inherits one. A shell would be a second console process, and the
 * `*Sync` calls copy a child's stderr into the host's unless stdio is given.
 * `test/architecture.test.ts` keeps `node:child_process` out of every other
 * source module.
 */
import { execFile, spawn, spawnSync } from "node:child_process"

/**
 * Stdout of `file` run with `args`. Rejects with the `execFile` error when the
 * command cannot start, exits nonzero, is aborted or is killed at `timeoutMs`
 * (`killed`). The error carries the child's `stderr`.
 */
export function runFile(
  file: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { cwd: options.cwd, encoding: "utf8", timeout: options.timeoutMs, windowsHide: true, signal: options.signal },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }))
        else resolve(stdout)
      },
    )
  })
}

/** Stdout of `file` run with `args` when it exits 0; `undefined` when it cannot start, fails or times out. */
export function runFileSync(file: string, args: readonly string[], timeoutMs: number): string | undefined {
  const { status, stdout } = spawnSync(file, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  return status === 0 ? stdout : undefined
}

/** A single private input stream and a bounded reply. Resolve only after the
 * child and both pipes have closed, including after abort and timeout. */
export function runByteWorker(file: string, args: string[], data: Uint8Array,
  options: { cwd: string; signal?: AbortSignal; timeoutMs: number; maxOutput: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const { signal } = options
    signal?.throwIfAborted()
    const child = spawn(file, args, {
      cwd: options.cwd, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"],
      // Do not forward any provider configuration or account credentials.
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, LANG: "C.UTF-8" },
    })
    let failure: Error | undefined
    let length = 0
    const chunks: Buffer[] = []
    const stop = (message: string) => {
      if (failure) return
      failure = new Error(message)
      child.stdin.destroy()
      if (child.pid && child.exitCode === null) child.kill("SIGKILL")
    }
    const cancel = () => stop("Document read cancelled")
    const timer = setTimeout(() => stop("Document read timed out"), options.timeoutMs)
    child.on("error", () => stop("Cannot run the bundled document reader"))
    child.stdin.on("error", () => stop("Cannot deliver the document to the reader"))
    child.stdout.on("error", () => stop("Cannot receive the document result"))
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return
      length += chunk.length
      if (length > options.maxOutput) return stop("Document result exceeded its limit")
      chunks.push(chunk)
    })
    child.once("close", code => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      if (signal?.aborted) reject(signal.reason)
      else if (failure || code !== 0) reject(failure ?? new Error("Document reader failed"))
      else resolve(Buffer.concat(chunks, length))
    })
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
    else child.stdin.end(data)
  })
}
