import { QUIET_REPLY_CAPABILITY_ID, s, type HelmxPluginContext, type Infer, type QuietReplyCapability, type QuietReplyInputs } from '@helmx/protocol'
import { isAwaitingAnswer } from '../conversation-state.js'
import { messageId } from './message-contracts.js'
import { sample } from './coordination.js'
import type { MessageDirectory } from './message-scope.js'
import { conflict, isReply, type Envelope, type MessageStore } from './message-store.js'

const publication = s.object({ messageIds: s.array(messageId, { minItems: 1, maxItems: 16, uniqueItems: true }),
  text: s.optional(s.string({ pattern: /\S/, maxLength: 8000 })), needsUser: s.optional(s.boolean()) })
type Publication = Infer<typeof publication> & { inputs: string[] }
export function registerReview(ctx: HelmxPluginContext, store: MessageStore, directory: MessageDirectory, running: () => boolean) {
  const requests = ctx.sessionDoc<Publication | null>('message-publication', null, { public: false, durable: true })
  // Recheck the exact consumed inputs even on continuation. A new requirement, an
  // outstanding approval or a handoff can invalidate an earlier publication request.
  function eligible(actor: number, inputs: QuietReplyInputs, request = requests.get(actor)) {
    if (!request || !running() || inputs.length !== request.inputs.length || inputs.some((i, n) => i.id !== request.inputs[n])) return
    const owners: Envelope[] = []
    for (const id of request.messageIds) {
      const reply = store.records.get(id)
      const owner = reply?.replyTo && store.records.get(reply.replyTo)
      if (!reply || !isReply(reply) || !owner || !owner.userRequested || owner.parentMessageId || owner.stoppedWaiting ||
        owner.replyConversationId !== actor || reply.targetConversationId !== actor || reply.replyVersion !== owner.handoffVersion || !directory.allowed(actor, owner.replyScope) || !directory.visible(reply) ||
        store.answer(owner) !== reply || reply.delivery !== 'delivered' || !inputs.some(i => i.id === reply.inputId) ||
        (reply.intent === 'blocked' && !request.needsUser)) return
      // Work requested by the same user input is summarized only when all of its
      // answers have arrived, even if they produced several separate quiet turns.
      const root = store.records.get(owner.rootMessageId)
      if (!request.needsUser && root?.source?.requestId && store.related(actor).some(other => {
        if (other.replyConversationId !== actor || !other.userRequested || !store.waiting(other)) return false
        const sibling = store.records.get(other.rootMessageId)
        return sibling?.source?.conversationId === root.source?.conversationId && sibling?.source?.requestId === root.source?.requestId
      })) return
      const peer = directory.get(owner.targetConversationId)
      if (peer && isAwaitingAnswer(peer)) return
      if (store.incoming(owner.targetConversationId).some(r => r.rootMessageId === owner.rootMessageId && r.intent === 'append' &&
        r.createdAt > owner.createdAt && r.delivery !== 'withdrawn' && r.delivery !== 'failed')) return
      owners.push(owner)
    }
    const errors: string[] = []
    const runs = sample(ctx, owners, errors)
    if (errors.length || owners.some(owner => runs(owner).some(run => run.status === 'running' || run.childConversationIds?.some(id => directory.get(id)?.pendingAskCount)))) return
    return request
  }
  function naturalReply(actor: number, inputs: QuietReplyInputs) {
    const messageIds: string[] = []
    for (const { id, meta } of inputs) {
      const keys = meta?.renderer === 'collaboration:batch' && Array.isArray(meta.messageIds) ? meta.messageIds
        : meta?.renderer === 'collaboration:message' ? [meta.messageId] : []
      if (!keys.length) return false
      for (const key of keys) {
        const row = typeof key === 'string' && store.records.get(key)
        if (!row || row.intent !== 'result' || row.inputId !== id) return false
        messageIds.push(row.messageId)
      }
    }
    return messageIds.length > 0 && !!eligible(actor, inputs, { messageIds, inputs: inputs.map(i => i.id) })
  }
  ctx.provide<QuietReplyCapability>(QUIET_REPLY_CAPABILITY_ID, {
    source(inputs) {
      for (const { meta } of inputs) {
        if (meta?.renderer === 'collaboration:batch') return '协作回复'
        if (meta?.renderer === 'collaboration:message' && typeof meta.sourceConversationId === 'number' && ['result', 'blocked'].includes(String(meta.intent))) return `协作回复 · #${meta.sourceConversationId}`
      }
    },
    publish: (id, inputs) => !!eligible(id, inputs) || naturalReply(id, inputs),
    resolve: (id, inputs) => eligible(id, inputs)?.text,
  })
  ctx.action({
    id: 'publish_reply', exposeToPrompt: false, inputSchema: publication, outputSchema: s.object({ published: s.literal(true) }),
    description: 'Optional in a quiet review. Ordinary verified results use your final answer directly. For a concrete user decision set needsUser with the relevant messageIds. Optional text is used if the turn ends without a final answer. Keep rework and pending approvals private.',
    async handler(input: Infer<typeof publication>, context) {
      const { conversationId: id, turnInputs = [], publishTurnReply } = context
      const request = { ...input, inputs: turnInputs.map(i => i.id), ...(input.text && { text: ctx.host.redact(input.text) }) }
      if (!id || !publishTurnReply || !eligible(id, turnInputs, request)) throw conflict('Only the current quiet reviewer can publish a verified reply')
      publishTurnReply(inputs => !!eligible(id, inputs))
      requests.set(id, request)
      await requests.flush()
      return { published: true as const }
    },
  })
}
