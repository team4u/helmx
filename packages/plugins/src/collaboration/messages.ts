import { DISPATCH_TOOLS_CAPABILITY_ID, HelmxError, s, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'
import { roleDispatchTools } from '../contracts.js'
import { createCoordination } from './coordination.js'
import { registerHandoffCandidates } from './handoff-candidates.js'
import { memberId, topLevel } from './member.js'
import {
  handoffInput, markResultReadInput, markResultReadOutput, messageCommand, messageReceipt, relationPage, relationQuery, routeFields, sendInput,
  type HandoffInput, type MessageCommand, type MessageReceipt, type RelationQuery, type SendInput,
} from './message-contracts.js'
import { createDelivery } from './message-delivery.js'
import { readRelations } from './message-relations.js'
import { registerReview } from './message-review.js'
import { createMessageRuntime } from './message-runtime.js'
import { canReadResult, createMessageDirectory } from './message-scope.js'
import { createSender, forbidden } from './message-send.js'
import { registerMessageService } from './message-service.js'
import { conflict, createMessageStore, isReply, receipt, route } from './message-store.js'
import { scopeChanged } from './message-target.js'

export function registerMessages(ctx: HelmxPluginContext, changed: () => void) {
  const store = createMessageStore(ctx, changed)
  const runtime = createMessageRuntime(ctx)
  const directory = createMessageDirectory(ctx)
  const delivery = createDelivery(ctx, store, directory)
  const sender = createSender(ctx, store, directory, delivery)
  const coordination = createCoordination(ctx, store, directory, runtime.assertRunning)
  registerHandoffCandidates(ctx, directory.resolveOwnerBinding)
  registerReview(ctx, store, directory, runtime.running)
  registerMessageService(ctx, store, directory, delivery, runtime, changed)
  ctx.provide(DISPATCH_TOOLS_CAPABILITY_ID, roleDispatchTools({ collaboration_send: { parameter: 'profileId', purpose: 'new conversation for an authorized independent request' } }))
  ctx.action<SendInput, MessageReceipt>({
    id: 'send', acceptsFiles: true, exposeToPrompt: false, exposeAsTool: { name: 'collaboration_send' }, scope: { topLevelOnly: true },
    description: 'Message a peer or create one if targetConversationId is omitted. Delegate only when authorized. Use a stable requestId. request and append expect a reply by default. For append, result, blocked or ack cite replyTo (messageId). Results wake the sender automatically for quiet review. Use expectedScope (null if independent) to share materials. targetScope selects a project.',
    inputSchema: sendInput, outputSchema: messageReceipt,
    presentationMetaSchema: s.object({ ...routeFields, renderer: s.literal('collaboration:message') }),
    projectPresentationMeta: (_, out) => ({ renderer: 'collaboration:message', ...route(out) }),
    handler: (input, context) => runtime.exclusive(() => sender.send(input, context)),
  })
  ctx.action({
    id: 'relations', readOnly: true, idempotent: true, exposeToPrompt: false, inputSchema: relationQuery, outputSchema: relationPage,
    description: 'List linked peers and shared activity. Set peerConversationId to page request roots newest first. Restricted peers have no shared activity.',
    handler(input: RelationQuery, context) {
      runtime.assertRunning()
      const actor = topLevel(ctx, memberId(input.conversationId, context))
      return readRelations(ctx, store, actor, input)
    },
  })
  ctx.action({
    id: 'mark_result_read', idempotent: true, exposeToPrompt: false, scope: { topLevelOnly: true },
    description: 'Mark exactly one delivered result as read for its recipient.', inputSchema: markResultReadInput, outputSchema: markResultReadOutput,
    handler: (input: { conversationId: number; messageId: string }, context) => runtime.exclusive(async () => {
      const id = memberId(input.conversationId, context)
      topLevel(ctx, id)
      const row = store.resolve(input.messageId)
      if (row.targetConversationId !== id || !directory.allowed(id, row.targetScope)) throw forbidden()
      if (!canReadResult(store, directory, row, id)) throw conflict('Choose a delivered result for this recipient')
      if (!row.resultRead) await store.save({ ...row, resultRead: true })
      return { messageId: row.messageId, read: true as const }
    }),
  })
  async function command(action: 'stop_waiting' | 'withdraw' | 'retry', input: MessageCommand, context: PluginActionContext) {
    const id = memberId(input.conversationId, context)
    const row = store.resolve(input.messageId)
    if (action === 'retry') {
      if (id !== row.sourceConversationId || !directory.allowed(id, row.sourceScope) || context.callerPrincipal && (row.sentByConversationId || row.attachments || row.references || row.options?.attachments)) throw forbidden()
      return sender.retry(row, context)
    }
    if (id !== row.replyConversationId || !directory.allowed(id, row.replyScope)) throw forbidden()
    if (action === 'stop_waiting') {
      if (!row.requireReply) throw conflict('This message did not request a reply')
      if (!row.stoppedWaiting) {
        row.stoppedWaiting = true
        await store.save(row)
        await delivery.flush(id)
      }
    } else if (row.delivery !== 'withdrawn') {
      if (!directory.visible(row)) throw scopeChanged()
      const sub = await delivery.lookup(row)
      if (!sub || sub.status !== 'queued' && !sub.unplaced) throw conflict('Only queued messages can be withdrawn')
      if (!sub.unplaced) await ctx.host.invokeAction('core:conversations', 'withdraw', { conversationId: row.targetConversationId, submissionId: sub.id })
      if (!await delivery.confirm(row) || store.resolve(row.messageId).delivery !== 'withdrawn') throw conflict('Message was placed before withdrawal')
    }
    return receipt(row)
  }
  for (const [id, description] of [
    ['stop_waiting', 'Stop waiting for this reply. The input and any actual execution are unaffected.'],
    ['withdraw', 'Withdraw one queued message before placement.'],
    ['retry', 'Retry delivery after checking its durable admission receipt. Use send for unstaged binary files.'],
  ] as const) ctx.action<MessageCommand, MessageReceipt>({
    id, description, exposeToPrompt: false, inputSchema: messageCommand, outputSchema: messageReceipt, scope: { topLevelOnly: true },
    handler: (input, context) => runtime.exclusive(() => command(id, input, context)),
  })
  for (const id of ['handoff', 'takeover'] as const) ctx.action<HandoffInput, MessageReceipt>({
    id, description: `Explicit ${id} of reply routing for one request. Pin its current recipient, handoff version and destination project (null if independent).`,
    inputSchema: handoffInput, outputSchema: messageReceipt, exposeToPrompt: false, scope: { topLevelOnly: true },
    handler: (input, context) => runtime.exclusive(async () => {
      const actor = memberId(input.conversationId, context)
      const row = store.resolve(input.messageId)
      const target = input.targetConversationId
      if (context.callerPrincipal || actor !== (id === 'handoff' ? input.expectedReplyConversationId : target)) throw forbidden()
      if (row.handoffVersion !== input.expectedHandoffVersion || row.replyConversationId !== input.expectedReplyConversationId) {
        throw new HelmxError('handoff_conflict', 'Reply recipient changed. Refresh before transferring.', 409)
      }
      if (!row.requireReply || row.stoppedWaiting || isReply(row) || target === row.targetConversationId || target === row.replyConversationId ||
        row.delivery === 'withdrawn' || row.delivery === 'failed') throw conflict('Select an active request and a different recipient')
      if (id === 'handoff' && !directory.allowed(actor, row.replyScope) || !directory.allowed(target, input.targetScope ?? undefined) || !directory.visible(row)) throw scopeChanged()
      topLevel(ctx, target)
      const pending = store.replies(row).filter(r => r.delivery === 'pending' || r.delivery === 'queued')
      for (const reply of pending) {
        if (reply.inputId) {
          if (!directory.get(reply.targetConversationId)) throw conflict('Cannot verify admission to the deleted recipient')
          await delivery.confirm(reply)
        }
        if (reply.delivery === 'queued') throw conflict('A prior reply is still queued')
        if (reply.delivery === 'pending' && (reply.attachments || reply.references)) throw conflict('Cannot redirect shared materials')
      }
      // A lost admission response can turn into a confirmed receipt in the loop above.
      if (store.answer(row)?.delivery === 'delivered') throw conflict('The current recipient already received a reply')
      if (!directory.allowed(target, input.targetScope ?? undefined) || !directory.visible(row)) throw scopeChanged()
      row.replyConversationId = target
      row.handoffVersion++
      if (input.targetScope) row.replyScope = input.targetScope
      else delete row.replyScope
      const redirected = pending.filter(r => r.delivery === 'pending')
      for (const reply of redirected) {
        delete reply.inputId
        reply.targetConversationId = target
        if (input.targetScope) reply.targetScope = input.targetScope
        else delete reply.targetScope
        reply.replyVersion = row.handoffVersion
      }
      await store.save(row, ...redirected)
      if (redirected.length) await delivery.flush(target)
      return receipt(row)
    }),
  })
  return coordination
}
