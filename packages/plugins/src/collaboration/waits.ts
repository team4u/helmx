import { AsyncLocalStorage } from 'node:async_hooks'
import {
  assertJsonSafe, HelmxError, SCHEMA_PRIMITIVES, isConversationArchived, isJsonObject, sameJsonValue, s,
  type ConversationEntry, type ConversationSubmissionInfo, type HelmxPluginContext, type Infer, type PluginActionContext, type ResourceDelegation,
} from '@helmx/protocol'
import { armChunkedTimer, defaultSchedulerClock, type TimerHandle } from '../durable-scheduler.js'
import { isAwaitingAnswer } from '../conversation-state.js'
import { createScopeWriter } from '../scope-writes.js'
import { PendingTasks } from '../task-lifetime.js'
import { getConversationOrUndefined, isConversationNotFoundError, reportPluginError } from '../shared-helpers.js'
import { TRIGGER_ID_SCHEMA, triggerRequestPrefix, triggerSourceTag } from '../triggers/contracts.js'
import { canAccess } from '../resource-access.js'
import { assertInstance, guard, receiptResource } from './access.js'
import { cid } from './contracts.js'
import { memberId, topLevel } from './member.js'
import { messageId } from './message-contracts.js'
import { keyOf } from './message-store.js'

const instant = s.integer({ minimum: 0, maximum: 8_640_000_000_000_000, description: 'Absolute Unix milliseconds (UTC). Resolve the requested timezone first.' })
const timeoutAt = s.optional(instant)
const conversationId = s.optional(cid)
export const waitSchema = s.union([
  s.object({ kind: s.literal('at'), at: instant, timeoutAt }),
  s.object({ kind: s.literal('check'), at: instant, condition: s.string({ pattern: /\S/, maxLength: 500 }), timeoutAt }, {
    description: 'Wake once to check this external condition. The timer does not establish that it holds.',
  }),
  s.object({ kind: s.literal('online'), nodeId: SCHEMA_PRIMITIVES.nodeIdString, timeoutAt }),
  s.object({ kind: s.literal('replies'), messageIds: s.array(messageId, {
    minItems: 1, uniqueItems: true, description: 'Wait for replies to ALL listed outgoing messages in this conversation.',
  }), timeoutAt }),
  s.object({ kind: s.literal('ask'), askId: s.string({ pattern: /\S/, maxLength: 256 }), conversationId, timeoutAt }),
  s.object({ kind: s.literal('message'), conversationId, timeoutAt }),
  s.object({ kind: s.literal('attachment'), conversationId, timeoutAt }),
  s.object({ kind: s.literal('trigger'), triggerKind: s.enum(['webhook', 'cron']), triggerId: TRIGGER_ID_SCHEMA, conversationId, timeoutAt }, {
    description: 'A committed trigger input. Without conversationId, also include the trigger’s isolated and dedicated conversations.',
  }),
], { description: 'One-shot wait. conversationId defaults to the conversation being woken. timeoutAt takes precedence, including after restart.' })
export type Wait = Infer<typeof waitSchema>
const requestId = s.string({ pattern: /\S/, maxLength: 128 })
const register = s.object({ conversationId, requestId, wait: waitSchema })
const cancel = s.object({ conversationId, requestId })
const list = s.object({ conversationId })
const view = s.object({
  conversationId: cid, requestId, wait: waitSchema, since: instant,
  status: s.enum(['waiting', 'cancelled', 'submitted', 'unplaced']), submissionId: s.optional(cid),
  outcome: s.optional(s.enum(['matched', 'timeout', 'unavailable'])), reason: s.optional(s.string()),
})
type RecordRow = Infer<typeof view> & { delegation: ResourceDelegation; matchedId?: number }
const project = ({ delegation: _, matchedId: _matched, ...row }: RecordRow): Infer<typeof view> => row
type Watch = { key: string; row: RecordRow; timer?: TimerHandle; firing: boolean; failures: number }
const waitId = (id: number, request: string) => `${id}:${keyOf(request)}`
const wakeKey = (id: number, request: string) => `collaboration:wait:${keyOf(id, request)}`
const iso = (at: number) => new Date(at).toISOString()
function conditionText(wait: Wait): string {
  const where = 'conversationId' in wait && wait.conversationId ? `会话 #${wait.conversationId} ` : ''
  switch (wait.kind) {
    case 'at': return `到达 ${iso(wait.at)}`
    case 'check': return `${iso(wait.at)} 检查一次「${wait.condition}」`
    case 'online': return `节点 ${wait.nodeId} 上线`
    case 'replies': return `消息 ${wait.messageIds.join('、')} 已全部收到回复`
    case 'ask': return `${where}AskDoc ${wait.askId} 结算`
    case 'message': return `${where}收到用户消息`
    case 'attachment': return `${where}收到用户附件`
    case 'trigger': return `${where}收到 ${triggerSourceTag(wait.triggerKind, wait.triggerId)} 触发输入`
  }
}

function inputMatches({ wait, since }: RecordRow, { kind, data }: ConversationEntry): boolean {
  // Admission time matters here. A follow-up submitted before the wait can commit much later.
  if (kind !== 'helmx.input' || !isJsonObject(data) || typeof data.createdAt !== 'number' || data.createdAt <= since) return false
  if (wait.kind === 'trigger') {
    return data.origin === 'trigger' && typeof data.id === 'string' && data.id.startsWith(triggerRequestPrefix(wait.triggerKind, wait.triggerId))
  }
  return data.origin === 'human' && (wait.kind === 'message' || (wait.kind === 'attachment' &&
    Array.isArray(data.attachments) && data.attachments.some(item => isJsonObject(item) && typeof item.id === 'string' && item.id.length > 0)))
}

export function registerWaits(ctx: HelmxPluginContext, deps: {
  replyStatus(conversationId: number, messageId: string): 'completed' | 'pending' | 'unavailable'
}) {
  const { host } = ctx
  const records = ctx.sessionDoc<RecordRow[]>('waits', [])
  const writes = createScopeWriter('wait_reentrant', 'Cannot change waits from a wake-up hook')
  const clock = defaultSchedulerClock()
  const watches = new Map<string, Watch>()
  const live = new PendingTasks()
  const unsubscribe: Array<() => void> = []
  // A reply callback may originate inside the message writer. Never deliver from that context.
  const outsideWrite = AsyncLocalStorage.snapshot()
  const current = (w: Watch) => watches.get(w.key) === w && !host.isClosing
  const waiting = (w: Watch) => !w.firing && !w.row.outcome && current(w)

  function evidence(id: number, wait: Wait, matchedId?: number) {
    const source = matchedId ?? ('conversationId' in wait ? wait.conversationId : undefined)
    if (source) host.guardConversationAccess(source, 'read')
    if (wait.kind === 'online') host.assertResourceAccess([{ provider: 'core:nodes', kind: 'node', id: wait.nodeId }], 'read')
    if (wait.kind === 'replies') for (const messageId of wait.messageIds) {
      assertInstance(ctx, 'message', messageId, 'read')
      deps.replyStatus(id, messageId)
    }
  }
  function disclose(row: RecordRow) {
    assertInstance(ctx, 'wait', waitId(row.conversationId, row.requestId), 'read')
    host.guardConversationAccess(row.conversationId, 'read')
    evidence(row.conversationId, row.wait, row.matchedId)
    return project(row)
  }
  function remove(w: Watch) {
    w.timer?.clear()
    watches.delete(w.key)
  }
  async function save(row: RecordRow) {
    const id = row.conversationId
    const before = records.get(id)
    records.set(id, [...before.filter(r => r.requestId !== row.requestId), row])
    try { await records.flush() }
    catch (error) {
      // A rejected cancellation must not leave a cancelled record with a live timer.
      if (before.length) records.set(id, before)
      else records.delete(id)
      throw error
    }
    return row
  }
  function retry(w: Watch) {
    w.firing = false
    schedule(w, clock.now() + Math.min(300_000, 1000 * 2 ** w.failures++))
  }
  function run(w: Watch, fn: () => Promise<void>) {
    const waking = w.firing
    void live.track(outsideWrite(() => Promise.resolve().then(() => host.withDelegation(w.row.delegation, () => {
      disclose(w.row)
      return fn()
    }))).catch(detail => {
      if (!current(w) || w.firing !== waking) return
      reportPluginError(host, { logTag: 'collaboration', title: `Wait failed (${w.key})`, detail, notify: !w.failures })
      retry(w)
    }))
  }

  async function submitted(w: Watch, receipt: ConversationSubmissionInfo) {
    const result = await save({ ...w.row, submissionId: receipt.id, status: receipt.unplaced ? 'unplaced' : 'submitted' })
    remove(w)
    return result
  }
  function fire(w: Watch, reason?: string, outcome: 'matched' | 'unavailable' = 'matched', matchedId?: number) {
    if (!current(w) || w.firing) return
    w.firing = true
    w.timer?.clear()
    run(w, () => writes.enqueue(async () => {
      if (!current(w)) return
      const { conversationId: id, wait, requestId } = w.row
      const targetAccess = guard(ctx, [id, 'send'], [id, 'run'])
      const sourceId = matchedId ?? w.row.matchedId ?? ('conversationId' in wait ? wait.conversationId : undefined)
      const sourceAccess = sourceId && host.guardConversationAccess(sourceId, 'read')
      const check = () => {
        targetAccess()
        if (sourceAccess) sourceAccess()
        assertInstance(ctx, 'wait', waitId(id, requestId), 'send')
        evidence(id, wait, sourceId)
      }
      check()
      // Persist the original evidence before admission. Retries use this exact text and submission key.
      if (!w.row.outcome) {
        const { timeoutAt } = wait
        const expired = timeoutAt !== undefined && clock.now() >= timeoutAt
        w.row = await save({ ...w.row, ...(matchedId && { matchedId }), outcome: expired ? 'timeout' : outcome,
          reason: host.redact(expired ? `等待超时（${iso(timeoutAt)}），原条件为「${conditionText(wait)}」` : reason ?? conditionText(wait)) })
      }
      let receipt = await host.getConversationSubmission(id, w.key)
      if (!receipt) {
        if (!current(w)) return
        const target = topLevel(ctx, id)
        if (isAwaitingAnswer(target) || target.status === 'working' || isConversationArchived(target) || !host.nodeIpc.isOnline(target.nodeId ?? 'local')) return retry(w)
        await host.deliverAgentReport(id, `[等待 ${requestId}] ${w.row.reason}`, {
          requestId: w.key, whenBusy: 'reject', whenPendingAsk: 'reject', expectedStateSeq: target.stateChangeSeq,
          meta: { renderer: 'collaboration:wait', requestId, outcome: w.row.outcome },
          assertBeforeCommit() {
            check()
            if (!current(w)) throw new HelmxError('wait_inactive', 'This wait is no longer active', 409)
          },
        })
        receipt = await host.getConversationSubmission(id, w.key)
        if (!receipt) throw new HelmxError('wait_not_admitted', 'Missing wake-up submission receipt', 409)
      }
      disclose(w.row)
      if (current(w)) await submitted(w, receipt)
    }))
  }

  function schedule(w: Watch, next: number) {
    w.timer?.clear()
    const deadline = w.row.outcome ? undefined : w.row.wait.timeoutAt
    const at = deadline !== undefined && deadline > clock.now() ? Math.min(deadline, next) : next
    w.timer = armChunkedTimer(clock, at, () => evaluate(w))
  }

  function evaluate(w: Watch) {
    if (w.row.outcome) return fire(w)
    if (!waiting(w)) return
    const { wait } = w.row
    const now = clock.now()
    if (wait.timeoutAt !== undefined && wait.timeoutAt <= now) return fire(w)
    if (wait.kind === 'at' || wait.kind === 'check') {
      if (wait.at <= now) return fire(w)
      return schedule(w, wait.at)
    }
    if (wait.timeoutAt !== undefined) schedule(w, wait.timeoutAt)
    run(w, async () => {
      if (!waiting(w)) return
      if (wait.kind === 'replies') {
        const states = wait.messageIds.map(id => deps.replyStatus(w.row.conversationId, id))
        const missing = states.indexOf('unavailable')
        if (missing >= 0) fire(w, `消息 ${wait.messageIds[missing]} 不可用，无法核实全部回复。`, 'unavailable')
        else if (states.every(s => s === 'completed')) fire(w)
        return
      }
      if (wait.kind === 'online') {
        if (host.nodeIpc.isOnline(wait.nodeId)) fire(w)
        return
      }
      const id = wait.conversationId ?? w.row.conversationId
      if (wait.kind === 'ask') {
        // ask.resolved omits the conversation. A missing AskDoc is never evidence of settlement.
        const asks = await host.invokeAction('core:asks', 'list', { conversationId: id })
        if (!Array.isArray(asks)) throw new Error('Invalid core:asks.list result')
        const ask = asks.find(a => isJsonObject(a) && a.id === wait.askId && a.conversationId === id)
        if (ask && (ask.status === 'answered' || ask.status === 'cancelled' || ask.status === 'superseded')) {
          fire(w, `会话 #${id} AskDoc ${wait.askId} 已结算（${ask.status}）`)
        }
        return
      }
      const ids = new Set([id])
      if (wait.kind === 'trigger' && wait.conversationId === undefined) {
        const tag = triggerSourceTag(wait.triggerKind, wait.triggerId)
        host.visitConversations({ tag, visit(c) { if (c.tags.includes(tag)) ids.add(c.id) } })
      }
      for (const sourceId of ids) {
        if (!waiting(w)) return
        try { await replay(w, sourceId) } catch (err) {
          if (!isConversationNotFoundError(err)) throw err
        }
      }
    })
  }

  function receive(w: Watch, id: number, entry: ConversationEntry) {
    const { wait } = w.row
    if (wait.kind !== 'trigger' && wait.kind !== 'message' && wait.kind !== 'attachment') return
    if (!waiting(w) || !inputMatches(w.row, entry)) return
    const other = (wait.conversationId ?? w.row.conversationId) !== id
    if (other && (wait.kind !== 'trigger' || wait.conversationId !== undefined)) return
    if (!canAccess(() => host.guardConversationAccess(id, 'read', w.row.delegation))) return
    if (other && wait.kind === 'trigger') {
      const tag = triggerSourceTag(wait.triggerKind, wait.triggerId)
      if (!getConversationOrUndefined(host, id)?.tags.includes(tag)) return
    }
    fire(w, `${conditionText(wait)}（#${id} / ${entry.id}）`, 'matched', id)
  }

  async function replay(w: Watch, id: number) {
    const read = host.guardConversationAccess(id, 'read')
    let cursor: string | undefined
    do {
      // A delayed follow-up can be committed after a newer steer. Admission timestamps are not a cursor.
      const page = await host.getConversationDetail(id, { cursor, limit: 100, view: 'compact' })
      if (!waiting(w)) return
      read()
      for (const entry of page.entries) {
        receive(w, id, entry)
        if (!waiting(w)) return
      }
      cursor = page.nextCursor
    } while (cursor)
  }

  function watch(row: RecordRow) {
    if (!unsubscribe.length || host.isClosing || row.status !== 'waiting') return
    const key = wakeKey(row.conversationId, row.requestId)
    if (watches.has(key)) return
    const w = { key, row, firing: false, failures: 0 }
    watches.set(key, w)
    evaluate(w)
  }
  function refreshReplies() {
    for (const w of watches.values()) if (w.row.wait.kind === 'replies' && waiting(w)) evaluate(w)
  }
  function resolve(id: number | undefined, context: PluginActionContext) {
    const target = memberId(id, context)
    topLevel(ctx, target)
    return target
  }
  const identify = (input: Infer<typeof cancel>, context: PluginActionContext) => waitId(memberId(input.conversationId, context), input.requestId)
  function readReceipt(key: string) {
    const id = Number(key.split(':', 1)[0])
    host.guardConversationAccess(id, 'read')
    const row = records.get(id).find(item => waitId(id, item.requestId) === key)
    if (!row) throw new HelmxError('resource_changed', 'Wait receipt is missing', 409)
    disclose(row)
  }
  ctx.action<Infer<typeof register>, Infer<typeof view>>({
    resource: receiptResource(ctx, 'wait', 'send', identify, readReceipt),
    id: 'wait', exposeToPrompt: false, inputSchema: register, outputSchema: view,
    description: 'Schedule one durable wake-up and return immediately. Use replies with outgoing messageIds to wait for all replies. Reuse requestId for retries. A check is a reminder to verify the condition.',
    handler({ conversationId, requestId, wait }, context) {
      const id = resolve(conversationId, context)
      if ('conversationId' in wait && wait.conversationId !== undefined) memberId(wait.conversationId, context)
      const delegation = host.captureDelegation()
      const check = guard(ctx, [id, 'send'], [id, 'run'])
      const snapshot = assertJsonSafe({ requestId, wait }, { redact(text) {
        if (host.redact(text) !== text) throw new HelmxError('validation_error', 'Waits must not contain registered secrets', 400)
        return text
      } }) as { requestId: string; wait: Wait }
      writes.assertIdle()
      return writes.enqueue(async () => {
        check()
        evidence(id, wait)
        const previous = records.get(id).find(r => r.requestId === requestId)
        if (previous && !sameJsonValue(previous.wait, snapshot.wait)) throw new HelmxError('request_id_conflict', 'Changed waits require a new requestId', 409)
        const row = previous ?? await save({ conversationId: id, delegation, ...snapshot, since: clock.now(), status: 'waiting' })
        watch(row)
        return disclose(row)
      })
    },
  })
  ctx.action<Infer<typeof list>, { items: Infer<typeof view>[] }>({
    id: 'waits', exposeToPrompt: false, inputSchema: list, outputSchema: s.object({ items: s.array(view) }), readOnly: true, idempotent: true,
    description: 'List durable waits, reasons and wake-up submission receipts for one conversation.',
    handler({ conversationId }, context) { return { items: records.get(resolve(conversationId, context)).filter(row => canAccess(() => disclose(row))).map(project) } },
  })
  ctx.action<Infer<typeof cancel>, Infer<typeof view>>({
    resource: receiptResource(ctx, 'wait', 'control', identify, readReceipt),
    id: 'wait_cancel', exposeToPrompt: false, inputSchema: cancel, outputSchema: view,
    description: 'Cancel a one-shot wait by its original requestId. Already submitted inputs cannot be recalled.',
    handler({ conversationId, requestId }, context) {
      const id = resolve(conversationId, context)
      const check = guard(ctx, [id, 'control'])
      writes.assertIdle()
      return writes.enqueue(async () => {
        const row = records.get(id).find(r => r.requestId === requestId)
        if (!row) throw new HelmxError('not_found', 'Unknown wait', 404)
        check()
        disclose(row)
        if (row.status !== 'waiting') return project(row)
        const w = watches.get(wakeKey(id, requestId))
        if (w && row.outcome) {
          const receipt = await host.getConversationSubmission(id, w.key)
          check()
          if (receipt) return disclose(await submitted(w, receipt))
        }
        const cancelled = await save({ ...row, status: 'cancelled' })
        if (w) remove(w)
        return disclose(cancelled)
      })
    },
  })

  ctx.service({
    id: 'waits',
    start() {
      if (unsubscribe.length) return
      unsubscribe.push(host.onEvent('node.changed', ({ node, removed }) => {
        if (!node.online || removed) return
        for (const w of watches.values()) {
          const { wait } = w.row
          if ((wait.kind === 'online' && wait.nodeId === node.id) || w.row.outcome) evaluate(w)
        }
      }), host.onEvent('ask.resolved', ({ askId }) => {
        for (const w of watches.values()) if (w.row.wait.kind === 'ask' && w.row.wait.askId === askId) evaluate(w)
      }), host.onEvent('conversation.entry', ({ conversationId: id, entry }) => {
        if (entry.kind !== 'helmx.input') return
        for (const w of watches.values()) receive(w, id, entry)
      }), host.onEvent('conversation.deleted', ({ conversationId }) => {
        for (const w of watches.values()) if (w.row.conversationId === conversationId) remove(w)
        refreshReplies()
      }), host.onEvent('conversation.upsert', ({ conversation }) => {
        if (conversation.status === 'working' || isAwaitingAnswer(conversation)) return
        for (const w of watches.values()) if (w.row.outcome && w.row.conversationId === conversation.id) evaluate(w)
      }))
    },
    reconcile() {
      for (const id of records.listConversationIds()) for (const row of records.get(id)) watch(row)
    },
    liveTasks: () => live.size ? [`wait:${live.size}`] : [],
    async stop() {
      for (const off of unsubscribe.splice(0)) off()
      for (const w of watches.values()) w.timer?.clear()
      watches.clear()
      await live.drain()
      await writes.drain()
    },
  })
  return { refreshReplies }
}
