import { isJsonObject, type HelmxPluginContext, type TurnSettledPayload } from '@helmx/protocol'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability } from '../contracts.js'
import { isAwaitingAnswer } from '../conversation-state.js'
import { asDeletedConversationId } from '../shared-helpers.js'
import { COLLABORATION_SCOPE_CAPABILITY_ID, scopeProvider } from './contracts.js'
import { canAccess } from '../resource-access.js'
import { readable } from './access.js'
import { sample } from './coordination.js'
import type { Delivery } from './message-delivery.js'
import type { MessageDirectory } from './message-scope.js'
import type { createMessageRuntime } from './message-runtime.js'
import { diagnostic, isReply, keyOf, type Envelope, type MessageStore } from './message-store.js'

export function registerMessageService(ctx: HelmxPluginContext, store: MessageStore, directory: MessageDirectory, delivery: Delivery,
  runtime: ReturnType<typeof createMessageRuntime>, changed: () => void) {
  const { host } = ctx
  const { background } = runtime
  const off: (() => void)[] = []
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const grace = 30_000
  function schedule(row: Envelope, at: number) {
    if (!runtime.running() || timers.has(row.messageId)) return
    const timer = setTimeout(() => {
      timers.delete(row.messageId)
      void background(() => check(row.messageId))
    }, Math.max(0, at - Date.now()))
    timer.unref()
    timers.set(row.messageId, timer)
  }
  async function check(messageId: string, interrupted?: string) {
    const row = store.records.get(messageId)
    if (row) await host.withDelegation(row.delegation, () => checkOriginal(row, interrupted))
  }
  async function checkOriginal(row: Envelope, interrupted?: string) {
    const { messageId } = row
    if (!readable(ctx, row) || !store.waiting(row) || store.answer(row) || !row.replyConversationId || !row.replyScope || row.delivery !== 'delivered') return
    const target = directory.get(row.targetConversationId)
    if (target) {
      if (!directory.visible(row) || isAwaitingAnswer(target)) return
      if (!interrupted) {
        if (!row.endedAt) return
        if (row.endedAt + grace > Date.now()) return schedule(row, row.endedAt + grace)
      }
      const errors: string[] = []
      const executions = sample(ctx, [row], errors)(row)
      if (errors.length || executions.some(run => run.status === 'running' || run.childConversationIds?.some(id => directory.get(id)?.pendingAskCount)) ||
        store.related(row.targetConversationId).some(child => child.parentMessageId === row.messageId && store.waiting(child))) return schedule(row, Date.now() + grace)
    }
    const id = keyOf('missing-reply', messageId, row.handoffVersion)
    if (store.records.has(id)) return
    const text = !target ? `Conversation #${row.targetConversationId} was deleted before replying.`
      : `Conversation #${row.targetConversationId} ${interrupted ?? 'finished'} without a reply. Check the original input and execution evidence before continuing.`
    // A mixed or interrupted turn may include private, unrelated text. Only relay the fact.
    const notice: Envelope = { delegation: row.delegation, messageId: id, rootMessageId: row.rootMessageId, replyTo: row.messageId, intent: 'blocked', automatic: true,
      createdAt: store.nextTime(), sourceConversationId: row.targetConversationId, targetConversationId: row.replyConversationId,
      sourceScope: row.targetScope, targetScope: row.replyScope,
      fingerprint: id, replyVersion: row.handoffVersion, text, requireReply: false, delivery: 'pending' }
    if (!canAccess(() => delivery.guardDelivery(notice))) return schedule(row, Date.now() + grace)
    await store.save(notice)
    await delivery.flush(row.replyConversationId)
  }
  async function settle(payload: TurnSettledPayload, rows: Envelope[]) {
    for (const row of rows) {
      if (!store.records.has(row.messageId) || !host.withDelegation(row.delegation, () => readable(ctx, row))) continue
      if (row.delivery === 'queued') await delivery.confirm(row)
      if (!row.endedAt) { row.endedAt = payload.settledAt; await store.save(row) }
      await check(row.messageId, payload.outcome === 'completed' ? undefined : payload.outcome)
    }
    await delivery.flush(payload.conversation.id)
  }
  ctx.hook.onTurnSettled(payload => {
    const id = payload.conversation.id
    const rows = store.incoming(id).filter(row => row.requireReply && payload.inputs.some(i => i.origin === 'agent' && i.id === row.inputId))
    if (rows.length || store.incoming(id).some(r => isReply(r) && r.delivery === 'pending')) return background(() => settle(payload, rows))
  })
  async function reconcile(id?: number, startup = false) {
    const obsolete: Envelope[] = []
    const recipients = new Set<number>()
    for (const row of id ? store.related(id) : [...store.records.values()]) {
      if (!directory.get(row.sourceConversationId) && !directory.get(row.targetConversationId) && !(row.replyConversationId && directory.get(row.replyConversationId))) {
        obsolete.push(row)
        continue
      }
      if (!host.withDelegation(row.delegation, () => readable(ctx, row))) continue
      if (isReply(row) && row.delivery === 'pending') {
        if (row.needsFiles || row.options?.attachments?.length && !row.attachments) {
          row.delivery = 'failed'
          row.error = 'Attachment staging was interrupted. Retry with the original materials.'
          await store.save(row)
        } else recipients.add(row.targetConversationId)
        continue
      }
      if (row.delivery === 'queued' || (startup && (row.delivery === 'pending' || row.delivery === 'failed' || store.waiting(row)))) {
        try {
          const sub = await delivery.lookup(row)
          if (sub) {
            await delivery.confirm(row, sub)
            if (sub.status === 'unanswered' && !sub.unplaced) await check(row.messageId, 'was interrupted')
          } else if (row.delivery === 'pending' || row.delivery === 'queued') {
            row.delivery = 'failed'
            row.error = 'No admission receipt. Retry the original message explicitly.'
            await store.save(row)
          }
        } catch (error) { row.error = diagnostic(ctx, error); await store.save(row) }
      }
      await check(row.messageId)
    }
    await store.remove(obsolete)
    for (const recipient of recipients) await delivery.flush(recipient)
  }
  // Invalidate on summary and execution changes only. Live text deltas are not activity changes.
  function related(id: number, parent?: number) {
    if (!store.records.size) return false
    const seen = new Set<number>()
    while (!store.hasParticipant(id)) {
      if (!parent || seen.has(parent)) return false
      seen.add(parent)
      id = parent
      parent = directory.get(id)?.parentConversationId
    }
    return true
  }
  function refresh(id?: number) {
    if (!store.records.size) return
    if (id && !store.related(id).some(row => (row.targetConversationId === id || row.sourceConversationId === id) &&
      (row.delivery === 'queued' || row.delivery === 'pending' || row.endedAt && store.waiting(row)))) return
    return background(() => reconcile(id))
  }
  ctx.service({
    id: 'collaboration-messages', prepare: store.prepare, reconcile: () => runtime.exclusive(() => reconcile(undefined, true), true),
    start() {
      runtime.start()
      off.push(
        host.onEvent('conversation.entry', ({ conversationId, entry }) => {
          const { data } = entry
          if (entry.kind !== 'helmx.input' || !isJsonObject(data) || data.origin !== 'agent' || typeof data.id !== 'string' || !data.id.startsWith('collaboration:')) return
          return background(async () => {
            const rows = store.incoming(conversationId).filter(row => row.inputId === data.id && !row.targetEntryId && host.withDelegation(row.delegation, () => readable(ctx, row)))
            for (const row of rows) row.targetEntryId = entry.id
            if (rows.length) await store.save(...rows)
          })
        }),
        host.onEvent('conversation.upsert', ({ conversation }) => {
          if (related(conversation.id, conversation.parentConversationId)) changed()
          return refresh(conversation.id)
        }),
        host.onEvent('plugin.session_doc.updated', ({ doc }) => {
          if (!store.records.size || !ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
            .some(p => p.pluginId === doc.pluginId && p.impl.activityDocs.includes(doc.name))) return
          if (related(doc.conversationId, directory.get(doc.conversationId)?.parentConversationId)) changed()
        }),
        host.onEvent('conversation.live', ({ live }) => refresh(live.conversationId)),
        host.onEvent('conversation.deleted', payload => {
          const id = asDeletedConversationId(payload)
          if (id) return background(async () => { if (!directory.get(id)) { await reconcile(id); changed() } })
        }),
        host.onEvent('node.changed', ({ node }) => { if (node.online) return refresh() }),
        host.onEvent('plugin.doc.updated', ({ doc }) => {
          if (doc.name === scopeProvider(ctx, doc.pluginId)?.impl.directoryDoc) { changed(); void refresh() }
          else if (ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID).some(p => p.pluginId === doc.pluginId && p.impl.activityDocs.includes(doc.name))) {
            changed()
            void refresh()
          }
        }),
        ctx.onCapabilityChanged(COLLABORATION_SCOPE_CAPABILITY_ID, () => { changed(); void refresh() }),
        ctx.onCapabilityChanged(CONVERSATION_ACTIVITY_CAPABILITY_ID, () => { changed(); void refresh() }),
      )
    },
    liveTasks: runtime.liveTasks,
    async stop() {
      runtime.stop()
      for (const unsubscribe of off.splice(0)) unsubscribe()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      await runtime.drain()
    },
  })
}
