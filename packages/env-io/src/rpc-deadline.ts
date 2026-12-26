/** Bound a single wait. Only the caller knows whether expiry can cancel the underlying RPC. */
export function withinRpcDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
  options: { unref?: boolean; signal?: AbortSignal; abortError?: () => Error } = {},
): Promise<T> {
  const { signal } = options
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      try { resolve(onTimeout()) } catch (error) { reject(error) }
    }, timeoutMs)
    if (options.unref) timer.unref()
    function cleanup() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    // Cancel synchronously, even when the RPC result is already queued as a microtask.
    function abort() {
      cleanup()
      reject(options.abortError?.() ?? signal?.reason)
    }
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    operation.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}
