import { randomUUID } from 'node:crypto'
import { withAbortSignal, type Context } from '@earendil-works/chord/context'
import { FileError, type FileChange, type FileWatcher, type Result, type WatchTarget } from '@earendil-works/pi-durable/env'
import { isEnvWatchOpen, isEnvWatchResult, type EnvWatchEvent, type NodeEnvRpcFunctions } from '@helmx/protocol'
import type { NodeRpcResolver } from './remote-env.js'

const MAX_PENDING_CHANGES = 128
const MAX_PENDING_CHARS = 256 * 1024

export type StopWatch = () => Promise<void>

export async function openRemoteWatch(
  resolver: NodeRpcResolver, nodeId: string, cwd: string, timeoutMs: number,
  active: Set<StopWatch>, resolve: (context: Context) => Promise<NodeEnvRpcFunctions>,
  targets: readonly WatchTarget[], onChange: (change: FileChange) => void, context: Context,
): Promise<Result<FileWatcher, FileError>> {
  const watchId = randomUUID()
  const input = { watchId, cwd, targets }
  if (!isEnvWatchOpen(input)) return { ok: false, error: new FileError('invalid', 'Invalid watch request') }
  if (context.abortSignal?.aborted) return { ok: false, error: new FileError('aborted', 'Watch cancelled') }

  const controller = new AbortController()
  const pending: FileChange[] = []
  let queuedChars = 0
  let ready = false
  let closing: Promise<void> | undefined
  let unsubscribe: (() => void) | undefined
  let owner: NodeEnvRpcFunctions | undefined
  const interrupted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
  })
  const timer = setTimeout(() => void stop(new FileError('unknown', 'Watch open timed out')), timeoutMs)
  const abort = () => void stop(new FileError('aborted', 'Watch cancelled'))
  const stopHandle = () => stop(new FileError('aborted', 'Watch stopped'))

  function stop(reason: FileError) {
    if (closing) return closing
    clearTimeout(timer)
    context.abortSignal?.removeEventListener('abort', abort)
    unsubscribe?.()
    pending.length = 0
    closing = Promise.resolve().then(async () => {
      // birpc orders stop after open even if the open response has not arrived yet.
      if (!owner || resolver.getNodeEnvRpc(nodeId) !== owner) return
      let deadline: NodeJS.Timeout | undefined
      try {
        await Promise.race([owner.envWatchStop!({ watchId }), new Promise<void>(done => {
          deadline = setTimeout(done, timeoutMs)
        })])
      } catch { /* transport loss tears down the generation's watch manager */ }
      finally { clearTimeout(deadline) }
    }).finally(() => active.delete(stopHandle))
    controller.abort(reason)
    return closing
  }

  function deliver(change: FileChange) {
    try { onChange(change) } catch { /* isolate consumer exceptions from the connection */ }
  }

  function receive(event?: EnvWatchEvent) {
    if (closing) return
    const change = event?.change
    if (!change || change.kind === 'failed') {
      const error = change ? new FileError(change.error.code, change.error.message, change.error.path)
        : new FileError('unknown', `Node ${nodeId} disconnected during watch`)
      void stop(error)
      if (ready) deliver({ kind: 'failed', error })
      return
    }
    if (ready) return deliver(change)
    // Before the mode arrives retain bounded coverage. One overflow subsumes all queued paths.
    if (pending[0]?.kind === 'overflow') return
    if (change.kind === 'paths') {
      for (const path of change.paths) queuedChars += path.length
    }
    if (change.kind === 'overflow' || pending.length >= MAX_PENDING_CHANGES || queuedChars > MAX_PENDING_CHARS) {
      pending.splice(0, pending.length, { kind: 'overflow' })
    } else pending.push(change)
  }

  active.add(stopHandle)
  context.abortSignal?.addEventListener('abort', abort, { once: true })
  try {
    const rpc = await Promise.race([resolve(withAbortSignal(controller.signal, context)), interrupted])
    controller.signal.throwIfAborted()
    unsubscribe = resolver.subscribeWatch?.(nodeId, rpc, watchId, receive)
    if (!unsubscribe || typeof rpc.envWatchOpen !== 'function' || typeof rpc.envWatchStop !== 'function') throw new FileError('not_supported', `Node ${nodeId} does not support watch`)
    owner = rpc
    const result: unknown = await Promise.race([rpc.envWatchOpen(input), interrupted])
    controller.signal.throwIfAborted()
    if (resolver.getNodeEnvRpc(nodeId) !== rpc) throw new FileError('unknown', 'Watch connection replaced')
    if (!isEnvWatchResult(result)) throw new FileError('invalid', 'Invalid watch open response')
    if (!result.ok) throw new FileError(result.error.code, result.error.message, result.error.path)
    clearTimeout(timer)
    ready = true
    for (const change of pending) {
      if (closing) break
      deliver(change)
    }
    pending.length = 0
    return { ok: true, value: { mode: result.value.mode, stop: stopHandle } }
  } catch (error) {
    const failure = error instanceof FileError ? error : new FileError('unknown', String(error))
    void stop(failure)
    return { ok: false, error: failure }
  }
}
