import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { type ExecutionEnv, type FileChange } from '@earendil-works/pi-durable/env'
import { HelmxError, computeCrossOsPosixRelative, type ScopedFileChange, type ScopedFileWatcher, type ScopedWatchTarget } from '@helmx/protocol'
import { normalizeScopedRelPath } from './scoped-path.js'

const MAX_HINTS = 512

/** The watcher can report an ancestor, a replaced directory, or events during
 * open. Check containment again before publishing even a relative path. */
export async function watchScopedTarget(
  env: ExecutionEnv, root: string, shape: 'posix' | 'win32', absolute: string,
  target: ScopedWatchTarget, notify: (event: ScopedFileChange) => void, signal?: AbortSignal,
): Promise<ScopedFileWatcher> {
  const pending = new Set<string>()
  let overflow = false
  let draining = false
  let closed = false
  let handle: ScopedFileWatcher | undefined
  const controller = new AbortController()
  const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT)
  const abort = () => { void stop() }
  let stopping: Promise<void> | undefined
  function stop(): Promise<void> {
    if (stopping) return stopping
    closed = true
    signal?.removeEventListener('abort', abort)
    controller.abort()
    return stopping = handle?.stop() ?? Promise.resolve()
  }
  function fail(code: string, message: string) {
    if (closed) return
    void stop()
    deliver({ kind: 'failed', error: { code, message } })
  }
  function deliver(event: ScopedFileChange) {
    try { notify(event) } catch (error) {
      process.emitWarning(`File watch listener threw: ${String(error)}`, { code: 'watch_callback_error' })
    }
  }
  async function checkScope() {
    const result = await env.canonicalPath(absolute, context)
    if (!result.ok) {
      // A missing descendant is itself a useful change. Check its ancestors
      // so a replaced parent cannot redirect the subscription outside the root.
      if (result.error.code !== 'not_found' || root === absolute) throw result.error
      const parts = target.path.split('/')
      let cursor = root
      for (const name of ['', ...parts.slice(0, -1)]) {
        if (name) cursor += `${shape === 'win32' ? '\\' : '/'}${name}`
        const info = await env.fileInfo(cursor, context)
        if (!info.ok && info.error.code === 'not_found' && name) return
        if (!info.ok || info.value.kind !== 'directory') throw new Error('Watch parent changed')
      }
      return
    }
    if (computeCrossOsPosixRelative(root, result.value, shape) !== target.path) throw new Error('Watch target changed scope')
  }
  async function flush() {
    if (!handle || draining || closed) return
    draining = true
    try {
      while (!closed && (overflow || pending.size)) {
        const event: ScopedFileChange = overflow ? { kind: 'overflow' } : { kind: 'paths', paths: [...pending] }
        pending.clear()
        overflow = false
        await checkScope()
        if (!closed) deliver(event)
      }
    } catch {
      fail('watch_invalidated', 'File watch scope could not be verified')
    } finally { draining = false }
  }
  const receive = (change: FileChange) => {
    if (closed) return
    if (change.kind === 'failed') { fail(change.error.code, 'File watcher stopped'); return }
    if (change.kind === 'overflow') overflow = true
    else for (const path of change.paths) {
      if (pending.size >= MAX_HINTS) { overflow = true; break }
      const rel = computeCrossOsPosixRelative(root, path, shape)
      if (rel === undefined || computeCrossOsPosixRelative(absolute, path, shape) === undefined) { overflow = true; continue }
      try { pending.add(normalizeScopedRelPath(rel, { allowEmpty: true })) } catch { overflow = true }
    }
    void flush()
  }
  if (signal?.aborted) throw new HelmxError('aborted', 'File watch cancelled', 499)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const result = await env.watch([{ ...target, path: absolute }], receive, context)
    if (!result.ok) throw new HelmxError(result.error.code, `File watch failed for '${target.path}' (${result.error.code})`, result.error.code === 'not_supported' ? 501 : 502)
    const watcher = result.value
    if (closed) {
      await watcher.stop(BACKGROUND_CONTEXT)
      throw new HelmxError('aborted', 'File watch cancelled', 499)
    }
    handle = { get mode() { return watcher.mode }, stop: () => watcher.stop(BACKGROUND_CONTEXT) }
    await checkScope()
    if (closed) throw new HelmxError('aborted', 'File watch cancelled', 499)
    void flush()
    return { get mode() { return watcher.mode }, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
