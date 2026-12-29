import { AsyncLocalStorage } from 'node:async_hooks'
import { HelmxError, isConversationArchived, type ConversationLive, type ConversationSummary, type HelmxPluginContext } from '@helmx/protocol'
import { WORKTREE_ATTACHMENT_CAPABILITY_ID } from '../contracts.js'
import { createScopeWriter } from '../scope-writes.js'
import { asDeletedConversationId, getConversationOrUndefined, reportPluginError } from '../shared-helpers.js'
import { watchActivity } from './activity.js'
import { COLLABORATION_SCOPE_CAPABILITY_ID, scopeProvider } from './contracts.js'
import type { Work, WorkLedger } from './work-ledger.js'
import type { DispatchLifecycle } from './dispatch-lifecycle.js'
import type { createDispatchProgress } from './dispatch-progress.js'
import { assignedOwner, type DispatchScope } from './dispatch-scope.js'
import { scopeChanged } from './dispatch-target.js'
import type { registerWorkActions } from './work-actions.js'

export function createDispatchRuntime(ctx: HelmxPluginContext) {
  const { host } = ctx
  // Keep a single ledger writer even when the scope owner is disabled or reloaded.
  const writes = createScopeWriter('dispatch_write_reentrant', 'Cannot change dispatches from a hook invoked by their own write')
  const scopeReplaced = Symbol('scope replaced while waiting')
  async function exclusive<T>(fn: () => Promise<T>, recovery = false): Promise<T> {
    writes.assertIdle()
    for (;;) {
      const provider = scopeProvider(ctx)?.impl
      const run = () => writes.enqueue(async (): Promise<T | typeof scopeReplaced> => {
        if (provider !== scopeProvider(ctx)?.impl) return scopeReplaced
        return fn()
      })
      const result = await (provider ? provider.exclusive(run) : run())
      if (result !== scopeReplaced) return result
      // Reacquire the new owner's lock only for a recovery job that has not started.
      if (!recovery || host.isClosing) throw scopeChanged()
    }
  }

  // Notifications can originate inside a scope write. Queue their work outside that write's async context.
  const outsideWrite = AsyncLocalStorage.snapshot()
  const live = new Set<Promise<void>>()
  let running = false
  function background(fn: () => Promise<void>) {
    if (!running || host.isClosing) return
    const job = outsideWrite(() => exclusive(fn, true)).catch(detail => {
      reportPluginError(host, { logTag: 'collaboration', title: 'Dispatch recovery failed', detail })
    }).finally(() => live.delete(job))
    live.add(job)
    if (!writes.writing()) return job
  }
  const assertRunning = () => {
    if (!running) throw new HelmxError('plugin_context_expired', 'This collaboration instance is no longer active.', 409)
  }
  return {
    exclusive, background, assertRunning, running: () => running,
    start() { running = true },
    stop() { running = false },
    liveTasks: () => live.size ? [`collaboration-dispatch:${live.size}`] : [],
    drain: () => Promise.all(live),
  }
}

export function registerDispatchService(ctx: HelmxPluginContext, ledger: WorkLedger, deps: {
  runtime: ReturnType<typeof createDispatchRuntime>
  work: ReturnType<typeof registerWorkActions>
  progress: ReturnType<typeof createDispatchProgress>
  directory: DispatchScope
  lifecycle: DispatchLifecycle
  batchResults(id: number): Promise<void>
  changed(id: string | string[]): void
}) {
  const { host } = ctx
  const { runtime, work, progress, directory, lifecycle, batchResults, changed } = deps
  const { background, running } = runtime
  const { queued, asking, outstanding, blocked } = ledger
  const { recipient } = directory
  const { drain } = lifecycle
  const { checkBlocker, schedule } = progress
  const archivedOwners = new Set<number>()
  const unsub: Array<() => void> = []
  const reconcile = () => lifecycle.reconcile(progress)
  const hasPendingReports = () => running() && !host.isClosing && (ledger.outbox.size > 0 || ledger.wakes.size > 0)

  function retry(id?: number) {
    if (!hasPendingReports()) return
    const relevant = (task: Work) => id === undefined || assignedOwner(task) === id
    const waking = (task: Work) => id === undefined || task.wake?.recipient === id
    if ([...ledger.outbox].some(relevant) || [...ledger.wakes].some(waking)) return background(async () => {
      for (const task of ledger.wakes) if (waking(task)) await work.flush(task)
      const owners = new Set<number>()
      for (const task of ledger.outbox) {
        const target = recipient(task)
        if (target && relevant(task)) owners.add(target)
      }
      if (ledger.outbox.size > 1) for (const target of owners) await batchResults(target)
      for (const task of ledger.outbox) if (relevant(task)) await drain(task)
    })
  }

  function onUpsert(conversation: ConversationSummary) {
    const { id, pendingAskCount, status } = conversation
    const archived = isConversationArchived(conversation)
    if (archived !== archivedOwners.has(id)) {
      if (archived) archivedOwners.add(id)
      else archivedOwners.delete(id)
      const affected = [...ledger.open].filter(t => assignedOwner(t) === id)
      if (affected.length) changed(affected.map(t => t.workId))
    }
    if (!pendingAskCount && status === 'done') for (const task of ledger.byTarget.get(id) ?? []) schedule(task)
    if (asking.size) for (const task of ledger.byTarget.get(id) ?? []) {
      if (asking.has(task) && !blocked(task)) {
        asking.delete(task)
        changed(task.workId)
      }
    }
    if ((pendingAskCount || status === 'error' || [...queued].some(t => t.targetConversationId === id)) && outstanding(id).length) return background(async () => {
      // Re-read after acquiring the writer. A withdrawal or report may have won the race.
      for (const task of outstanding(id)) {
        if (task.wake && (!pendingAskCount || task.wake.queued)) await work.flush(task)
        await checkBlocker(task)
      }
      if (!pendingAskCount) for (const task of ledger.outbox) if (recipient(task) === id) await drain(task)
    })
    if (!pendingAskCount) return retry(id)
  }

  function onLive(live: ConversationLive) {
    const idle = !live.queuedInputs?.length && hasPendingReports() && getConversationOrUndefined(host, live.conversationId)
    const delivery = idle && idle.status !== 'working' && !idle.pendingAskCount ? retry(live.conversationId) : undefined
    if (!queued.size) return delivery
    const removed = [...queued].filter(t => t.targetConversationId === live.conversationId && !live.queuedInputs?.some(i => i.meta?.workId === t.workId))
    if (removed.length) return background(async () => {
      for (const task of removed) if (queued.has(task)) {
        if (task.wake?.queued) await work.flush(task)
        await checkBlocker(task)
      }
    })
    return delivery
  }

  function directoryChanged() {
    work.waits.refresh()
    changed('')
  }

  ctx.service({
    id: 'collaboration-dispatch', prepare: ledger.prepare, reconcile: () => runtime.exclusive(reconcile, true),
    start() {
      runtime.start()
      for (const task of ledger.open) {
        const owner = getConversationOrUndefined(host, assignedOwner(task))
        if (owner && isConversationArchived(owner)) archivedOwners.add(owner.id)
      }
      work.waits.start()
      unsub.push(
        watchActivity(ctx, {
          scope: () => new Set([...ledger.open].map(t => t.targetConversationId)),
          interested: id => ledger.byTarget.has(id),
          key: (id, { workId }) => workId && ledger.records.get(workId)?.targetConversationId === id ? workId : undefined,
          changed(workIds) { if (workIds.size) changed([...workIds]) },
        }),
        host.onEvent('conversation.upsert', ({ conversation }) => onUpsert(conversation)),
        host.onEvent('conversation.live', ({ live }) => onLive(live)),
        host.onEvent('node.changed', ({ node }) => { if (node.online) return retry() }),
        host.onEvent('plugin.doc.updated', ({ doc }) => {
          // Directory notifications can be awaited by the scope writer that owns the queue.
          if (!ledger.open.size || doc.name !== scopeProvider(ctx, doc.pluginId)?.impl.directoryDoc) return
          directoryChanged()
          void retry()
        }),
        ctx.onCapabilityChanged(WORKTREE_ATTACHMENT_CAPABILITY_ID, () => { if (ledger.wakes.size) void retry() }),
        ctx.onCapabilityChanged(COLLABORATION_SCOPE_CAPABILITY_ID, () => {
          if (!running() || host.isClosing || !ledger.records.size) return
          if (scopeProvider(ctx)) void background(reconcile)
          else directoryChanged()
        }),
        host.onEvent('conversation.deleted', payload => {
          const id = asDeletedConversationId(payload)
          if (id === undefined) return
          return background(async () => {
            if (directory.exists(id)) return
            archivedOwners.delete(id)
            await lifecycle.removeConversation(id)
          })
        }),
      )
    },
    liveTasks: () => [...runtime.liveTasks(), ...work.waits.liveTasks()],
    async stop() {
      runtime.stop()
      for (const off of unsub.splice(0)) off()
      progress.stop()
      await work.waits.stop()
      await runtime.drain()
      queued.clear()
      asking.clear()
    },
  })
}
