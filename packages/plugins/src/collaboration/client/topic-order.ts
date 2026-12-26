import type { ConversationAttention } from '@helmx/plugin-client'
import { monitorsRequest, topicKey, type Branch } from './topic-model.ts'

type Attention = ReadonlyMap<number, ConversationAttention> | undefined
const recentResults = 3
const priority = { question: 0, blocked: 1, working: 2, other: 3, result: 4 }

export function branchKey({ relation }: Branch) {
  return 'dispatchId' in relation ? relation.dispatchId : topicKey(relation)
}

function activity({ peer }: Branch, facts?: ConversationAttention) {
  if (facts?.target?.reason === 'question') return priority.question
  if (facts?.hasWaiting || facts?.hasError || facts?.target || peer.pendingAskCount || peer.status === 'blocked' || peer.status === 'error') return priority.blocked
  if (facts?.hasRunning || peer.status === 'working') return priority.working
}

function classify(branch: Branch, attention: Attention) {
  const { relation, peer, incoming } = branch
  const task = 'dispatchId' in relation ? relation : undefined
  const report = task?.reports.at(-1)
  const result = !('dispatchId' in relation) ? relation.conclusion
    : relation.status === 'result' && report?.kind === 'result' ? report : undefined
  // A later turn can keep a result visible, but cannot change the status of an old request.
  const outgoing = !incoming && (!task || task.scope || task.independent)
  const active = outgoing && (!task || monitorsRequest(task, peer))
  const candidate = outgoing && result && (!task || report?.delivery === 'delivered')
  const facts = active || candidate ? attention?.get(peer.id) : undefined
  const monitor = active && (!task || monitorsRequest(task, peer, facts?.target))
  const signal = monitor || candidate ? activity(branch, facts) : undefined
  const quiet = candidate && facts && signal === undefined && !facts.hasUnread && !peer.unread && !facts.following
  const live = monitor ? signal : undefined
  const blocked = task?.status === 'failed' || (task?.status === 'blocked' && !report?.automaticAsk)
  const waiting = task && !result && task.status !== 'closed'
  const rank = live === priority.question ? priority.question : blocked ? priority.blocked
    : live ?? (waiting ? priority.working : result ? priority.result : priority.other)
  return { branch, key: branchKey(branch), rank, time: result?.createdAt ?? 0, quiet }
}

export type MapOrder = { visible: string[]; hidden: Map<string, number> }

export function orderBranches(items: Branch[], attention: Attention, previous?: MapOrder) {
  const rows = items.map(branch => classify(branch, attention))
  if (!previous) rows.sort((a, b) => a.rank - b.rank || (a.rank === priority.result ? b.time - a.time : 0))
  const byKey = new Map(rows.map(row => [row.key, row]))
  const eligible = rows.filter(row => row.quiet)
  function olderResults() {
    return new Map(eligible.sort((a, b) => b.time - a.time).slice(recentResults).map(row => [row.key, row.time]))
  }
  const older = olderResults()
  // Only explicit collapse may add hidden keys. A revision keeps its React key but changes its timestamp.
  const hidden = previous ? new Map([...previous.hidden].filter(([key, time]) => {
    const row = byKey.get(key)
    return older.has(key) && row?.time === time
  })) : older
  const visible = new Set(previous?.visible.filter(key => byKey.has(key)))
  for (const { key } of rows) if (!hidden.has(key)) visible.add(key)
  const keys = [...visible]
  const unchanged = previous && previous.hidden.size === hidden.size && previous.visible.length === keys.length
    && keys.every((key, i) => previous.visible[i] === key)
  const order = unchanged ? previous : { visible: keys, hidden }
  function toggle(): MapOrder {
    if (hidden.size) return { visible: keys.concat([...hidden.keys()]), hidden: new Map() }
    return { visible: keys.filter(key => !older.has(key)), hidden: older }
  }
  return {
    order, items: keys.map(key => byKey.get(key)!.branch),
    toggle: hidden.size || eligible.length > recentResults ? toggle : undefined,
  }
}
