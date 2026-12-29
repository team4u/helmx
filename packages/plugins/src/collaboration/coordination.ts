import { HelmxError, pickDefinedFields, redactJsonValue, s, type HelmxPluginContext } from '@helmx/protocol'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability, type ConversationExecution } from '../contracts.js'
import { compactOneLine } from '../search-utils.js'
import { cid, sameScope, scopeProvider, type ConversationReport, type Collaboration } from './contracts.js'
import { memberId, topLevel } from './member.js'
import { messagePage, messageQuery, relationPage, type MessagePage, type MessageQuery, type RelationPage } from './message-contracts.js'
import type { MessageDirectory } from './message-scope.js'
import { chronological, diagnostic, isReply, receipt, type Envelope, type MessageStore } from './message-store.js'

// An execution may have been continued or steered. Only the recorded input and its
// proven descendants belong to the message. A shared target alone proves nothing.
export function executionsFor(row: Envelope, runs: ConversationExecution[]) {
  const result = new Map<string, ConversationExecution>()
  if (!row.inputId) return []
  let size: number
  do {
    size = result.size
    for (const run of runs) {
      const source = run.source
      if (source && ((source.conversationId === row.targetConversationId && (source.requestId === row.inputId || source.inputId === row.inputId)) ||
        (source.upstreamExecutionId && result.has(source.upstreamExecutionId)))) result.set(run.id, run)
    }
  } while (result.size !== size)
  return [...result.values()]
}
export function sample(ctx: HelmxPluginContext, rows: Envelope[], unavailable: string[]) {
  let ids = new Set(rows.map(r => r.targetConversationId))
  const seen = new Set(ids)
  const runs: ConversationExecution[] = []
  const providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
  while (ids.size) {
    const children = new Set<number>()
    for (const { impl, pluginId } of providers) {
      try {
        for (const { conversationId, execution } of impl.active(ids)) {
          if (!ids.has(conversationId)) continue
          runs.push(execution)
          for (const child of execution.childConversationIds ?? []) if (!seen.has(child)) {
            children.add(child)
            seen.add(child)
          }
        }
      } catch (error) { unavailable.push(`${pluginId}: ${diagnostic(ctx, error)}`) }
    }
    ids = children
  }
  return (row: Envelope) => executionsFor(row, runs)
}

export function createCoordination(ctx: HelmxPluginContext, store: MessageStore, directory: MessageDirectory, assertRunning: () => void) {
  function query(input: MessageQuery): MessagePage {
    assertRunning()
    const { conversationId: id, range = input.scope ? 'project' : 'related', offset = 0, limit = 30, after } = input
    if (input.scope && range !== 'project' || after && offset) throw new HelmxError('validation_error', 'scope requires project. after excludes offset.', 400)
    const provider = range === 'project' ? scopeProvider(ctx, input.scope?.pluginId) : undefined
    const group = input.scope ? provider?.impl.get(input.scope.id) : id && provider?.impl.resolve(id)
    if (range === 'project' && (!group || !provider)) throw new HelmxError('message_scope_unavailable', 'Project unavailable', 409)
    const scope = group && provider && { pluginId: provider.pluginId, id: group.id }
    const needle = input.q?.trim().toLowerCase()
    const participant = needle && /^#([1-9][0-9]*)$/.exec(needle)
    const unavailable: string[] = []
    const rows: Envelope[] = []
    const titles = new Map<number, string>()
    const title = (id: number) => {
      if (!titles.has(id)) titles.set(id, directory.get(id)?.title ?? '')
      return titles.get(id)
    }
    const candidates = range === 'related' && id ? store.related(id) : store.records.values()
    for (const row of candidates) {
      const ids = [row.sourceConversationId, row.targetConversationId, ...(row.replyConversationId ? [row.replyConversationId] : [])]
      if (range === 'related' && (!id || !ids.includes(id))) continue
      if (scope && !sameScope(scope, row.sourceScope) && !sameScope(scope, row.targetScope) && !sameScope(scope, row.replyScope)) continue
      if ((input.messageId && row.messageId !== input.messageId) || (input.replyTo && row.replyTo !== input.replyTo) ||
        (input.rootMessageId && row.rootMessageId !== input.rootMessageId) || (input.intent && row.intent !== input.intent) ||
        (input.sourceConversationId && row.sourceConversationId !== input.sourceConversationId) ||
        (input.targetConversationId && row.targetConversationId !== input.targetConversationId) ||
        (input.waiting !== undefined && store.waiting(row) !== input.waiting)) continue
      if (after && (row.createdAt > after.createdAt || (row.createdAt === after.createdAt && row.messageId <= after.messageId))) continue
      if (!directory.visible(row)) { unavailable.push(row.messageId); continue }
      if (needle && (participant ? !ids.includes(Number(participant[1])) : ![row.text, row.title, row.messageId, ...ids.map(title),
        JSON.stringify([row.evidence, row.attachments, row.attachmentNames, row.references])].some(value => value?.toLowerCase().includes(needle)))) continue
      rows.push(row)
    }
    const selected = rows.sort((a, b) => chronological(b, a)).slice(offset, offset + limit)
    const runs = sample(ctx, selected, unavailable)
    const items = selected.map(row => {
      const executions = runs(row)
      const reply = store.answer(row)
      return { ...receipt(row), text: row.text, ...pickDefinedFields(row, 'title', 'references', 'attachments', 'evidence', 'automatic', 'targetEntryId', 'worktreeBoundAt'),
        waiting: store.waiting(row), ...(reply && { replyMessageId: reply.messageId }),
        ...(executions.length && { executions: redactJsonValue(executions, text => ctx.host.redact(text), { stripUndefined: 'plain' }) as ConversationExecution[] }) }
    })
    return { items, total: rows.length, unavailable }
  }
  ctx.action({
    id: 'messages', readOnly: true, idempotent: true, exposeToPrompt: false, inputSchema: messageQuery, outputSchema: messagePage,
    description: 'Search messages by q (#ID, title, text, evidence), participant, messageId, replyTo or rootMessageId. Related by default. Use project or global for history. Page newest first with after {createdAt,messageId}.',
    handler(input: MessageQuery, context) {
      if (!context.callerPrincipal && !context.conversationId && !input.conversationId && (input.scope || input.range === 'global')) return query(input)
      const id = memberId(input.conversationId, context)
      topLevel(ctx, id)
      if (context.callerPrincipal && (input.scope || input.range && input.range !== 'related')) throw new HelmxError('forbidden', 'Scoped callers can read related messages only', 403)
      return query({ ...input, conversationId: id })
    },
  })
  ctx.action({
    id: 'relations', readOnly: true, idempotent: true, exposeToPrompt: false, inputSchema: s.object({ conversationId: cid }), outputSchema: relationPage,
    description: 'List distinct peers linked by messages. Restricted peers have no shared activity.',
    handler({ conversationId }: { conversationId: number }, context): RelationPage {
      const id = memberId(conversationId, context)
      topLevel(ctx, id)
      const items = new Map<number, RelationPage['items'][number]>()
      for (const row of store.related(id)) {
        if (row.intent !== 'request' && row.intent !== 'append' || !['queued', 'delivered'].includes(row.delivery)) continue
        const source = row.targetConversationId === id
        if (!source && row.sourceConversationId !== id && row.replyConversationId !== id) continue
        const peer = source ? row.sourceConversationId : row.targetConversationId
        if (!directory.get(peer) || !directory.visible(row)) continue
        if (!source && row.sourceConversationId !== id && directory.placement(id, row.replyScope) !== 'current') continue
        const restricted = !sameScope(source || row.sourceConversationId === id ? row.sourceScope : row.replyScope, row.targetScope)
        const old = items.get(peer)
        items.set(peer, { conversationId: peer, ...(source || old?.source ? { source: true } : {}), ...(restricted && { restricted: true }), updatedAt: Math.max(old?.updatedAt ?? 0, row.createdAt) })
      }
      return { items: [...items.values()].sort((a, b) => b.updatedAt - a.updatedAt) }
    },
  })
  const coordination: Collaboration = {
    pending(id, bindingMessageId) {
      assertRunning()
      return store.related(id).some(r => {
        if (r.targetConversationId === id && r.creation?.bindingPending && r.messageId === bindingMessageId) return false
        return (r.targetConversationId === id || r.replyConversationId === id) && (store.waiting(r) || r.delivery === 'pending')
      })
    },
    latest(id, scope) {
      assertRunning()
      let last: ConversationReport | undefined
      for (const row of store.related(id)) {
        if (row.sourceConversationId !== id || (row.intent !== 'result' && row.intent !== 'blocked') || !row.replyTo ||
          (scope && !sameScope(scope, row.sourceScope)) || !directory.visible(row) || (last && last.createdAt >= row.createdAt)) continue
        const owner = store.records.get(row.replyTo)
        if (!owner || store.answer(owner) !== row || store.superseded(owner)) continue
        last = { kind: row.intent, summary: compactOneLine(row.text, 500) ?? row.text.slice(0, 500), createdAt: row.createdAt, ...(row.sourceEntryId && { entryId: row.sourceEntryId }) }
      }
      return last
    },
    needsAttention(id, scope, executions) {
      assertRunning()
      for (const row of store.incoming(id)) {
        if (isReply(row) || scope && !sameScope(row.targetScope, scope) || !directory.visible(row) || row.stoppedWaiting) continue
        if (row.delivery === 'failed' || store.answer(row)?.automatic && !store.superseded(row)) return true
        if (executions && executionsFor(row, [...executions]).some(e => e.childConversationIds?.some(child => directory.get(child)?.pendingAskCount))) return true
      }
      return false
    },
  }
  function replyStatus(id: number, messageId: string): 'completed' | 'pending' | 'unavailable' {
    assertRunning()
    const row = store.records.get(messageId)
    if (!row || row.replyConversationId !== id || !row.requireReply || row.stoppedWaiting || !directory.visible(row) || !directory.allowed(id, row.replyScope)) return 'unavailable'
    if (store.answer(row)?.delivery === 'delivered') return 'completed'
    return store.waiting(row) ? 'pending' : 'unavailable'
  }
  return { ...coordination, query, replyStatus }
}
