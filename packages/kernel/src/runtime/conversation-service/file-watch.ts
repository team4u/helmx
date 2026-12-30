import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { HelmxError, type ConversationFileWatchFrame } from '@helmx/protocol'
import { inspectWorkspaceFile } from '../workspace-files.js'
import type { ConversationCtx, ReadConversationFileOptions } from './ctx.js'

export interface FileWatchOptions extends ReadConversationFileOptions {
  readonly signal: AbortSignal
  readonly emit: (frame: ConversationFileWatchFrame) => void
}

export async function watchConversationFile(ctx: ConversationCtx, id: number, path: string, options: FileWatchOptions): Promise<void> {
  const assertRead = ctx.guardConversationAccess(id, ['read'])
  const lifetime = new AbortController()
  const signal = AbortSignal.any([options.signal, lifetime.signal])
  const profileId = ctx.store.getConv(id)?.profileId
  const readOptions = { ...options, signal }
  const access = await ctx.fileAccess(id, path, readOptions)
  const { nodeId, cwd } = access
  const { resolvedPath, targets } = await inspectWorkspaceFile(access)
  const assertCurrent = () => {
    assertRead()
    const conversation = ctx.store.getConv(id)
    if (!conversation || conversation.profileId !== profileId || conversation.cwd !== cwd || conversation.nodeId !== nodeId) {
      throw new HelmxError('workspace_changed', 'Conversation workspace changed or was deleted', 409)
    }
  }
  const validate = async () => {
    assertCurrent()
    const current = await ctx.fileAccess(id, path, readOptions)
    assertCurrent()
    if (current.scope !== access.scope || (await inspectWorkspaceFile(current)).resolvedPath !== resolvedPath) {
      throw new HelmxError('file_changed', 'File target or access scope changed', 409)
    }
    assertCurrent()
    signal.throwIfAborted()
  }
  const unsubscribe = ctx.events.subscribe(({ event }) => {
    if ((event.type === 'conversation.deleted' && 'conversationId' in event && event.conversationId === id) ||
        (event.type === 'conversation.upsert' && 'conversation' in event && event.conversation.id === id)) {
      if (event.type === 'conversation.deleted') {
        lifetime.abort(new HelmxError('workspace_changed', 'Conversation was deleted', 409))
        return
      }
      try { assertCurrent() } catch (error) { lifetime.abort(error) }
    }
  })
  // Collapse bursts during remote validation, retaining the strongest rescan request.
  let pending: 'change' | 'overflow' | undefined
  let wake: (() => void) | undefined
  const notify = () => wake?.()
  signal.addEventListener('abort', notify)
  try {
    assertCurrent()
    signal.throwIfAborted()
    const result = await access.envFabric.envFor(nodeId, cwd).watch(targets, (event) => {
      if (event.kind === 'failed') {
        lifetime.abort(new HelmxError('file_watch_failed', `[${event.error.code}] ${event.error.message}`, 502))
        return
      }
      if (pending !== 'overflow') pending = event.kind === 'overflow' ? 'overflow' : 'change'
      notify()
    }, withAbortSignal(signal, BACKGROUND_CONTEXT))
    if (!result.ok) throw new HelmxError('file_watch_failed', `[${result.error.code}] ${result.error.message}`, 502)
    try {
      // Cover replacement between resolution and establishment of native/polling coverage.
      await validate()
      options.emit({ type: 'ready', mode: result.value.mode })
      while (!signal.aborted) {
        if (!pending) await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
        if (signal.aborted || !pending) break
        const type = pending
        pending = undefined
        await validate()
        options.emit({ type })
      }
    } finally { await result.value.stop(BACKGROUND_CONTEXT) }
  } catch (error) {
    if (!lifetime.signal.aborted) throw error
  } finally {
    unsubscribe()
    signal.removeEventListener('abort', notify)
  }
  if (lifetime.signal.aborted) throw lifetime.signal.reason
}
