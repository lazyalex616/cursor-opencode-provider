/** Stop waiting even when the underlying host operation ignores cancellation. */
export async function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  })
  try { return await Promise.race([cancelled, work]) }
  finally { signal.removeEventListener("abort", abort) }
}

/**
 * Bound a complete async operation, not only fetch(). Response body readers can
 * ignore abort signals, so Promise.race remains the authoritative deadline.
 *
 * Rejects with `timeoutError()` before aborting so callers observe the domain
 * timeout error rather than a generic AbortError.
 */
export async function withAbortDeadline<T>(
  timeoutMs: number,
  timeoutError: () => Error,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(timeoutError())
      controller.abort()
    }, timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([run(controller.signal), deadline])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
