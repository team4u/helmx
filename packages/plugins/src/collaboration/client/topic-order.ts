import { currentReport } from './work-model.ts'
import type { ConversationAttention } from '@helmx/plugin-client'
import { attentionTarget, monitorsRequest, topicKey, type Branch, type Request } from './topic-model.ts'

type Attention = ReadonlyMap<number, ConversationAttention> | undefined
const recentResults = 3
const priority = { question: 0, blocked: 1, working: 2, other: 3, result: 4 }

export function branchKey({ relation }: Branch) {
  return 'dispatchId' in relation ? relation.dispatchId : 'workId' in relation ? relation.workId : topicKey(relation)
}

function activity({ peer }: Branch, facts?: ConversationAttention, task?: Request) {
  const target = facts && attentionTarget(facts, peer, task)
  if (target?.reason === 'question') return priority.question
  if (target || (!task && (facts?.hasWaiting || facts?.hasError)) || peer.pendingAskCount || peer.status === 'blocked' || peer.status === 'error') return priority.blocked
  if (facts?.hasRunning || peer.status === 'working') return priority.working
}

function classify(branch: Branch, attention: Attention) {
  const { relation, peer, incoming, work } = branch
  const task = 'dispatchId' in relation ? relation : undefined
  const report = task && currentReport(task, work)
  const result = work?.phase === 'completed' ? { createdAt: report?.createdAt ?? work.updatedAt }
    : 'conclusion' in relation ? relation.conclusion : undefined
  // Only completed work can be folded. A delivery awaiting review still needs attention.
  const outgoing = !incoming && (!work || task?.scope || task?.independent)
  const active = outgoing && (!work || (task && monitorsRequest(task, peer)))
  const candidate = outgoing && result && (!work || report?.delivery === 'delivered')
  const facts = active || candidate ? attention?.get(peer.id) : undefined
  const signal = active || candidate ? activity(branch, facts, active ? task : undefined) : undefined
  const inactive = candidate && signal === undefined && !peer.unread
  const quiet = inactive && facts && !facts.hasUnread && !facts.following
  const unknown = inactive && !facts
  const live = active ? signal : undefined
  const blocked = work?.phase === 'uncertain' || work?.phase === 'blocked' || task?.status === 'failed' || (task?.status === 'blocked' && !report?.automaticAsk)
  const waiting = work && !result && work.phase !== 'cancelled'
  const rank = work?.ask || live === priority.question ? priority.question : blocked ? priority.blocked
    : live ?? (waiting ? priority.working : result ? priority.result : priority.other)
  return { branch, key: branchKey(branch), rank, time: result?.createdAt ?? 0, quiet, unknown }
}

export type MapOrder = { visible: string[]; hidden: Map<string, number>; recent: Map<string, number> }

export function orderBranches(items: Branch[], attention: Attention, previous?: MapOrder) {
  const rows = items.map(branch => classify(branch, attention))
  if (!previous) rows.sort((a, b) => a.rank - b.rank || (a.rank === priority.result ? b.time - a.time : 0))
  const byKey = new Map(rows.map(row => [row.key, row]))
  // Keep a temporarily unverified recent result in its slot. Unrelated unknown trees never take a slot.
  const eligible = rows.filter(row => row.quiet || (row.unknown && previous?.recent.get(row.key) === row.time))
    .sort((a, b) => b.time - a.time)
  const recent = new Map(eligible.slice(0, recentResults).map(row => [row.key, row.time]))
  const older = new Map(eligible.slice(recentResults).filter(row => row.quiet).map(row => [row.key, row.time]))
  // Only explicit collapse may add hidden keys. A revision keeps its React key but changes its timestamp.
  const hidden = previous ? new Map([...previous.hidden].filter(([key, time]) => {
    const row = byKey.get(key)
    return row?.time === time && (row.unknown || older.has(key))
  })) : older
  const visible = new Set(previous?.visible.filter(key => byKey.has(key)))
  for (const { key } of rows) if (!hidden.has(key)) visible.add(key)
  const keys = [...visible]
  const unchanged = previous && previous.hidden.size === hidden.size && previous.visible.length === keys.length
    && previous.recent.size === recent.size && [...recent].every(([key, time]) => previous.recent.get(key) === time)
    && keys.every((key, i) => previous.visible[i] === key)
  const order = unchanged ? previous : { visible: keys, hidden, recent }
  function toggle(): MapOrder {
    if (hidden.size) return { visible: keys.concat([...hidden.keys()]), hidden: new Map(), recent }
    return { visible: keys.filter(key => !older.has(key)), hidden: older, recent }
  }
  return {
    order, items: keys.map(key => byKey.get(key)!.branch),
    toggle: hidden.size || older.size ? toggle : undefined,
  }
}
