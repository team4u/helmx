import { QUIET_REPLY_CAPABILITY_ID, s, type HelmxPluginContext, type Infer, type QuietReplyCapability, type QuietReplyInputs, type ResourceDelegation } from '@helmx/protocol'
import { canAccess } from '../resource-access.js'
import { guardMessage, readable } from './access.js'
import { isAwaitingAnswer } from '../conversation-state.js'
import { messageId } from './message-contracts.js'
import { sample } from './coordination.js'
import type { MessageDirectory } from './message-scope.js'
import { conflict, isReply, type Envelope, type MessageStore } from './message-store.js'

const publication = s.object({ messageIds: s.array(messageId, { minItems: 1, maxItems: 16, uniqueItems: true }),
  text: s.optional(s.string({ pattern: /\S/, maxLength: 8000 })), needsUser: s.optional(s.boolean()) })
type Publication = Infer<typeof publication> & { inputs: string[]; delegation: ResourceDelegation }
export function registerReview(ctx: HelmxPluginContext, store: MessageStore, directory: MessageDirectory, running: () => boolean) {
  const requests = ctx.sessionDoc<Publication | null>('message-publication', null, { public: false, durable: true })
  const sameInputs = (request: Publication, inputs: QuietReplyInputs) =>
    inputs.length === request.inputs.length && inputs.every((input, i) => input.id === request.inputs[i])
  // Recheck the exact consumed inputs even on continuation. A new requirement, an
  // outstanding approval or a handoff can invalidate an earlier publication request.
  function eligible(actor: number, inputs: QuietReplyInputs, request = requests.get(actor)) {
    if (!request || !running() || !sameInputs(request, inputs)) return
    if (!canAccess(() => ctx.host.guardConversationAccess(actor, 'send', request.delegation))) return
    const owners: Envelope[] = []
    for (const id of request.messageIds) {
      const reply = store.records.get(id)
      const owner = reply?.replyTo && store.records.get(reply.replyTo)
      if (!reply || !isReply(reply) || !owner || !owner.userRequested || owner.parentMessageId || owner.stoppedWaiting ||
        owner.replyConversationId !== actor || reply.targetConversationId !== actor || reply.replyVersion !== owner.handoffVersion || !directory.allowed(actor, owner.replyScope) || !directory.visible(reply) ||
        store.answer(owner) !== reply || reply.delivery !== 'delivered' || !inputs.some(i => i.id === reply.inputId) ||
        (reply.intent === 'blocked' && !request.needsUser)) return
      if (!ctx.host.withDelegation(request.delegation, () => ctx.host.withDelegation(reply.delegation,
        () => readable(ctx, reply) && readable(ctx, owner)))) return
      // Wait for the current requirement of each independent request from this user input.
      const root = store.records.get(owner.rootMessageId)
      if (!request.needsUser && root?.source?.requestId && store.related(actor).some(other => {
        if (other.replyConversationId !== actor || !other.userRequested || !store.waiting(other) || store.superseded(other)) return false
        const sibling = store.records.get(other.rootMessageId)
        return sibling?.source?.conversationId === root.source?.conversationId && sibling?.source?.requestId === root.source?.requestId
      })) return
      const peer = directory.get(owner.targetConversationId)
      if (peer && isAwaitingAnswer(peer)) return
      if (store.superseded(owner)) return
      owners.push(owner)
    }
    const errors: string[] = []
    const runs = sample(ctx, owners, errors)
    if (errors.length || owners.some(owner => runs(owner).some(run => run.status === 'running' || run.childConversationIds?.some(id => directory.get(id)?.pendingAskCount)))) return
    return request
  }
  function naturalReply(inputs: QuietReplyInputs) {
    const messageIds: string[] = []
    for (const { id, meta } of inputs) {
      const keys = meta?.renderer === 'collaboration:batch' && Array.isArray(meta.messageIds) ? meta.messageIds
        : meta?.renderer === 'collaboration:message' ? [meta.messageId] : []
      if (!keys.length) return
      for (const key of keys) {
        const row = typeof key === 'string' && store.records.get(key)
        if (!row || !isReply(row) || row.inputId !== id || !row.replyTo) return
        const owner = store.records.get(row.replyTo)
        if (owner && store.superseded(owner)) continue
        if (row.intent !== 'result') return
        messageIds.push(row.messageId)
      }
    }
    if (messageIds.length) return { delegation: ctx.host.captureDelegation(), messageIds, inputs: inputs.map(i => i.id) }
  }
  function publicationFor(actor: number, inputs: QuietReplyInputs) {
    // A failed explicit decision must also veto implicit publication after a restart.
    const explicit = requests.get(actor)
    if (explicit && sameInputs(explicit, inputs)) return eligible(actor, inputs, explicit)
    const implicit = naturalReply(inputs)
    return implicit && eligible(actor, inputs, implicit)
  }
  ctx.provide<QuietReplyCapability>(QUIET_REPLY_CAPABILITY_ID, {
    source(inputs) {
      const first = inputs[0]
      const key = first?.meta?.renderer === 'collaboration:batch' && Array.isArray(first.meta.messageIds)
        ? first.meta.messageIds[0] : first?.meta?.messageId
      const row = typeof key === 'string' && store.records.get(key)
      if (!row || row.inputId !== first?.id) return
      // A batch may contain superseded replies or only one explicitly published decision.
      const publication = publicationFor(row.targetConversationId, inputs)
      if (!publication) return
      const ids = publication.messageIds
      const single = ids.length === 1 ? store.records.get(ids[0]!) : undefined
      const root = single && store.records.get(single.rootMessageId)
      const title = root && readable(ctx, root) && directory.visible(root) && directory.participates(root, row.targetConversationId) && root.title?.trim()
      const blocked = ids.some(id => store.records.get(id)?.intent === 'blocked')
      const label = blocked ? '协作受阻' : '协作回复'
      return {
        label: single ? `${label} · #${single.sourceConversationId}` : `${label} · ${ids.length}`,
        detail: { renderer: blocked ? 'collaboration:blocked' : 'collaboration:reply', ids,
          ...(single && { summary: title || `#${single.sourceConversationId}`, ...single.report }) },
      }
    },
    publish: (id, inputs) => !!publicationFor(id, inputs),
    resolve: (id, inputs) => eligible(id, inputs)?.text,
  })
  ctx.action({
    id: 'publish_reply', exposeToPrompt: false, inputSchema: publication, outputSchema: s.object({ published: s.literal(true) }),
    description: 'Optional in a quiet review. Ordinary verified results use your final answer directly. For a concrete user decision set needsUser with the relevant messageIds. Optional text is used if the turn ends without a final answer. Keep rework and pending approvals private.',
    async handler(input: Infer<typeof publication>, context) {
      const { conversationId: id, turnInputs = [], publishTurnReply } = context
      if (id) ctx.host.guardConversationAccess(id, 'send')
      for (const key of input.messageIds) guardMessage(ctx, store.resolve(key))
      const request = { ...input, delegation: ctx.host.captureDelegation(), inputs: turnInputs.map(i => i.id), ...(input.text && { text: ctx.host.redact(input.text) }) }
      if (!id || !publishTurnReply || !eligible(id, turnInputs, request)) throw conflict('Only the current quiet reviewer can publish a verified reply')
      publishTurnReply(inputs => !!eligible(id, inputs))
      requests.set(id, request)
      await requests.flush()
      return { published: true as const }
    },
  })
}
