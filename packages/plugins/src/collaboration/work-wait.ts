import { AsyncLocalStorage } from 'node:async_hooks'
import {
  SCHEMA_PRIMITIVES, isJsonObject, s, type ConversationEntry, type HelmxPluginContext, type Infer,
} from '@helmx/protocol'
import { armChunkedTimer, defaultSchedulerClock, type TimerHandle } from '../durable-scheduler.js'
import { getConversationOrUndefined, isConversationNotFoundError, reportPluginError } from '../shared-helpers.js'
import { TRIGGER_ID_SCHEMA, triggerRequestPrefix, triggerSourceTag } from '../triggers/contracts.js'
import { cid } from './contracts.js'

const instant = s.integer({ minimum: 0, maximum: 8_640_000_000_000_000, description: 'Absolute Unix milliseconds (UTC). Resolve the requested timezone first.' })
const timeoutAt = s.optional(instant)
const conversationId = s.optional(cid)
export const workWaitSchema = s.union([
  s.object({ kind: s.literal('at'), at: instant, timeoutAt }),
  s.object({ kind: s.literal('check'), at: instant, condition: s.string({ pattern: /\S/, maxLength: 500 }), timeoutAt }, {
    description: 'Wake once to check this external condition. The timer does not establish that it holds.',
  }),
  s.object({ kind: s.literal('online'), nodeId: SCHEMA_PRIMITIVES.nodeIdString, timeoutAt }),
  s.object({ kind: s.literal('work'), workIds: s.array(s.string({ pattern: /^[a-f0-9]{32}$/ }), {
    minItems: 1, uniqueItems: true, description: 'Wait for acceptance of ALL listed work items.',
  }), timeoutAt }),
  s.object({ kind: s.literal('ask'), askId: s.string({ pattern: /\S/, maxLength: 256 }), conversationId, timeoutAt }),
  s.object({ kind: s.literal('message'), conversationId, timeoutAt }),
  s.object({ kind: s.literal('attachment'), conversationId, timeoutAt }),
  s.object({ kind: s.literal('trigger'), triggerKind: s.enum(['webhook', 'cron']), triggerId: TRIGGER_ID_SCHEMA, conversationId, timeoutAt }, {
    description: 'A committed trigger input. Without conversationId, also include the trigger’s isolated and dedicated conversations.',
  }),
], { description: 'One-shot wait. conversationId defaults to the worker. timeoutAt takes precedence, including after restart.' })
export type WorkWait = Infer<typeof workWaitSchema>

export function waitDependencies(wait: WorkWait): string[] {
  return wait.kind === 'work' ? [...wait.workIds] : []
}

const iso = (at: number) => new Date(at).toISOString()
function conditionText(wait: WorkWait): string {
  const where = 'conversationId' in wait && wait.conversationId ? `会话 #${wait.conversationId} ` : ''
  switch (wait.kind) {
    case 'at': return `到达 ${iso(wait.at)}`
    case 'check': return `${iso(wait.at)} 检查一次「${wait.condition}」`
    case 'online': return `节点 ${wait.nodeId} 上线`
    case 'work': return `工作 ${wait.workIds.join('、')} 全部验收通过`
    case 'ask': return `${where}AskDoc ${wait.askId} 结算`
    case 'message': return `${where}收到用户消息`
    case 'attachment': return `${where}收到用户附件`
    case 'trigger': return `${where}收到 ${triggerSourceTag(wait.triggerKind, wait.triggerId)} 触发输入`
  }
}
export function describeWait(wait: WorkWait): string {
  return (wait.kind === 'check' ? '定于 ' : '等待') + conditionText(wait) + (wait.timeoutAt === undefined ? '' : `，${iso(wait.timeoutAt)} 超时`)
}

type Pending = { workId: string; revision: number; targetConversationId: number; wait: WorkWait; since: number }
type Watch = Pending & { timer?: TimerHandle; fired: boolean; failures: number }

function inputMatches({ wait, since }: Pending, { kind, data }: ConversationEntry): boolean {
  // Admission time matters here. A follow-up submitted before the wait can commit much later.
  if (kind !== 'helmx.input' || !isJsonObject(data) || typeof data.createdAt !== 'number' || data.createdAt <= since) return false
  if (wait.kind === 'trigger') {
    return data.origin === 'trigger' && typeof data.id === 'string' && data.id.startsWith(triggerRequestPrefix(wait.triggerKind, wait.triggerId))
  }
  return data.origin === 'human' && (wait.kind === 'message' || (wait.kind === 'attachment' &&
    Array.isArray(data.attachments) && data.attachments.some(item => isJsonObject(item) && typeof item.id === 'string' && item.id.length > 0)))
}

export function createWorkWaits({ host }: HelmxPluginContext, deps: {
  list(): Pending[]
  dependency(workId: string): 'completed' | 'pending' | 'unavailable'
  wake(workId: string, revision: number, reason: string): Promise<void>
}) {
  const clock = defaultSchedulerClock()
  const watches = new Map<string, Watch>()
  const live = new Set<Promise<void>>()
  const unsubscribe: Array<() => void> = []
  // refresh may run inside the same ledger writer that wake must acquire.
  const outsideWrite = AsyncLocalStorage.snapshot()
  const current = (w: Watch) => watches.get(w.workId) === w && !host.isClosing
  const waiting = (w: Watch) => !w.fired && current(w)

  function run(w: Watch, fn: () => Promise<void>) {
    const waking = w.fired
    const task = outsideWrite(() => Promise.resolve().then(fn)).catch(detail => {
      // A live delivery may already have won a race with a failing history lookup.
      if (!current(w) || w.fired !== waking) return
      reportPluginError(host, { logTag: 'collaboration', title: `Work wait failed (${w.workId})`, detail })
      w.fired = false
      const delay = Math.min(300_000, 1000 * 2 ** w.failures++)
      schedule(w, clock.now() + delay)
    }).finally(() => live.delete(task))
    live.add(task)
  }

  function fire(w: Watch, reason = conditionText(w.wait)) {
    if (!waiting(w)) return
    w.fired = true
    w.timer?.clear()
    run(w, async () => {
      if (!current(w)) return
      const { timeoutAt } = w.wait
      const expired = timeoutAt !== undefined && clock.now() >= timeoutAt
      await deps.wake(w.workId, w.revision, expired ? `等待超时（${iso(timeoutAt)}），原条件为「${conditionText(w.wait)}」` : reason)
    })
  }

  function schedule(w: Watch, next: number) {
    w.timer?.clear()
    const deadline = w.wait.timeoutAt
    const at = deadline !== undefined && deadline > clock.now() ? Math.min(deadline, next) : next
    w.timer = armChunkedTimer(clock, at, () => evaluate(w))
  }

  function evaluate(w: Watch) {
    if (!waiting(w)) return
    const { wait } = w
    const now = clock.now()
    if (wait.timeoutAt !== undefined && wait.timeoutAt <= now) return fire(w)
    if (wait.kind === 'at' || wait.kind === 'check') {
      if (wait.at <= now) return fire(w)
      return schedule(w, wait.at)
    }
    if (wait.timeoutAt !== undefined) schedule(w, wait.timeoutAt)
    run(w, async () => {
      if (!waiting(w)) return
      if (wait.kind === 'work' || wait.kind === 'online') {
        if (wait.kind === 'work') {
          const states = wait.workIds.map(id => deps.dependency(id))
          const missing = states.indexOf('unavailable')
          if (missing >= 0) fire(w, `依赖工作 ${wait.workIds[missing]} 已取消或删除，尚未满足验收条件。请重新核实。`)
          else if (states.every(s => s === 'completed')) fire(w)
        } else if (host.nodeIpc.isOnline(wait.nodeId)) fire(w)
        return
      }
      const id = wait.conversationId ?? w.targetConversationId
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
        for (const c of host.listConversations({ tag })) if (c.tags.includes(tag)) ids.add(c.id)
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
    const { wait } = w
    if (wait.kind !== 'trigger' && wait.kind !== 'message' && wait.kind !== 'attachment') return
    if (!waiting(w) || !inputMatches(w, entry)) return
    if ((wait.conversationId ?? w.targetConversationId) !== id) {
      if (wait.kind !== 'trigger' || wait.conversationId !== undefined) return
      const tag = triggerSourceTag(wait.triggerKind, wait.triggerId)
      if (!getConversationOrUndefined(host, id)?.tags.includes(tag)) return
    }
    fire(w, `${conditionText(wait)}（#${id} / ${entry.id}）`)
  }

  async function replay(w: Watch, id: number) {
    let cursor: string | undefined
    do {
      // A delayed follow-up can be committed after a newer steer. Admission timestamps are not a cursor.
      const page = await host.getConversationDetail(id, { cursor, limit: 100, view: 'compact' })
      if (!waiting(w)) return
      for (const entry of page.entries) {
        receive(w, id, entry)
        if (!waiting(w)) return
      }
      cursor = page.nextCursor
    } while (cursor)
  }

  function refresh() {
    if (!unsubscribe.length || host.isClosing) return
    const pending = new Map(deps.list().map(row => [row.workId, row]))
    for (const [key, w] of watches) {
      const row = pending.get(key)
      if (row && row.revision === w.revision && row.since === w.since) {
        pending.delete(key)
        if (w.wait.kind === 'work' || w.wait.kind === 'online') evaluate(w)
      } else {
        w.timer?.clear()
        watches.delete(key)
      }
    }
    for (const row of pending.values()) {
      const w = { ...row, fired: false, failures: 0 }
      watches.set(w.workId, w)
      evaluate(w)
    }
  }

  return {
    start() {
      if (unsubscribe.length) return
      unsubscribe.push(host.onEvent('node.changed', ({ node, removed }) => {
        if (!node.online || removed) return
        for (const w of watches.values()) if (w.wait.kind === 'online' && w.wait.nodeId === node.id) evaluate(w)
      }), host.onEvent('ask.resolved', ({ askId }) => {
        for (const w of watches.values()) if (w.wait.kind === 'ask' && w.wait.askId === askId) evaluate(w)
      }), host.onEvent('conversation.entry', ({ conversationId: id, entry }) => {
        if (entry.kind !== 'helmx.input') return
        for (const w of watches.values()) receive(w, id, entry)
      }))
      refresh()
    },
    refresh,
    liveTasks: () => live.size ? [`work-wait:${live.size}`] : [],
    async stop() {
      for (const off of unsubscribe.splice(0)) off()
      for (const w of watches.values()) w.timer?.clear()
      watches.clear()
      await Promise.all(live)
    },
  }
}
