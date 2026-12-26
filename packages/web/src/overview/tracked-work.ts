import { isPlainObject, isValidCoreOwnerId, type AskSpec, type ConversationSummary, type ConversationTrackingDoc } from '@helmx/protocol/browser'
import { canUseAssistant } from '../assistant/personal.js'
import { askDraftKey } from '../conversation/ask-dock/ask-drafts.js'
import type { HelmxExternalStore, HelmxZustandState } from '../lib/helmx-store.js'
import type { AttentionTreeAggregate } from '../shell/attention-model.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { selectAttentionTrees } from '../shell/use-attention-indicator.js'
import { readConversationDirectory, type ConversationDirectory } from './conversation-groups.js'
import type { PendingRequests } from './tree-attention.js'
import { directorySources } from './use-conversation-grouping.js'
import { trackingSources } from './use-conversation-tracking.js'

type Work = NonNullable<ConversationTrackingDoc['work']>[number]
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0
const text = (value: unknown) => typeof value === 'string' && !!value.trim()
function isWork(row: unknown): row is Work {
  if (!isPlainObject(row)) return false
  const { ask, scope } = row
  return text(row.workId) && positive(row.sourceConversationId) && positive(row.targetConversationId)
    && (row.ownerConversationId === undefined || positive(row.ownerConversationId))
    && text(row.title) && text(row.phase) && Number.isSafeInteger(row.updatedAt) && Number(row.updatedAt) >= 0
    && (ask === undefined || isPlainObject(ask) && positive(ask.conversationId) && text(ask.askId))
    && (scope === undefined || isPlainObject(scope) && text(scope.pluginId) && text(scope.id))
}

export interface TrackedWork {
  key: string
  workId: string
  title: string
  phase: string
  updatedAt: number
  target: ConversationSummary
  source: ConversationSummary
  ask?: AskSpec
  isCurrent: () => boolean
}

interface WorkInputs {
  docs: Readonly<Record<string, unknown>>
  trees: readonly AttentionTreeAggregate[]
  directories: readonly ConversationDirectory[]
  asks: PendingRequests
  active: ReadonlySet<string>
  conversationId?: number
  global: boolean
}

export function globalWork(state: HelmxZustandState, conversationId?: number) {
  return conversationId === undefined || canUseAssistant(state, conversationId)
}

/** Only the provider can bind work to a request or transfer its recipient. Never guess from a waiting worker. */
export function trackedWork(store: HelmxExternalStore, { docs, trees, directories, asks, active, conversationId, global }: WorkInputs) {
  const result = new Map<string, TrackedWork>()
  const unavailable = new Map<string, Pick<Work, 'workId' | 'title' | 'targetConversationId' | 'phase' | 'updatedAt'> & { key: string }>()
  let roots: Map<number, AttentionTreeAggregate> | undefined
  for (const [docKey, doc] of Object.entries(docs)) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation) || !Array.isArray(doc.work)) continue
    for (const work of doc.work) {
      if (!isWork(work) || work.phase === 'completed' || work.phase === 'cancelled') continue
      const owner = work.ownerConversationId
      const targetId = work.targetConversationId
      if (!global && conversationId !== owner && conversationId !== targetId) continue
      roots ??= new Map(trees.map(tree => [tree.root.id, tree]))
      const tree = roots.get(targetId)
      const key = JSON.stringify([docKey, work.workId])
      if (!tree) {
        // A missing execution can still have a result to review. Never expose a stale request or link.
        if (global && !store.getConversationSummary(targetId) && ['blocked', 'uncertain', 'review'].includes(work.phase)) {
          const { workId, title, targetConversationId, phase, updatedAt } = work
          unavailable.set(key, { key, workId, title, targetConversationId, phase, updatedAt })
        }
        continue
      }
      const scope = work.scope
      if (scope && !directories.some(d => {
        const group = d.groups.get(scope.id)
        return d.pluginId === scope.pluginId && group && !group.archived && d.byConversation.get(targetId) === group
          && (owner === undefined || d.byConversation.get(owner) === group)
      })) continue
      const ref = work.ask
      const source = ref ? tree.members.find(c => c.id === ref.conversationId) : tree.root
      if (!source) continue
      const ask = ref && asks.get(source.id)?.find(a => a.status === 'pending' && a.conversationId === source.id && a.id === ref.askId)
      if (ref && (!ask || ask.ownerPluginId && !isValidCoreOwnerId(ask.ownerPluginId) && !active.has(ask.ownerPluginId))) continue
      if (!result.has(key)) result.set(key, {
        key, workId: work.workId, title: work.title, phase: work.phase, updatedAt: work.updatedAt, target: tree.root, source, ask,
        isCurrent: () => {
          const current = currentWork(store, docKey, conversationId)?.work.find(item => item.key === key)
          return !!ask && !!current?.ask && current.target.id === targetId && askDraftKey(current.ask) === askDraftKey(ask)
        },
      })
    }
  }
  const newest = (a: { updatedAt: number; key: string }, b: { updatedAt: number; key: string }) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key)
  return { work: Array.from(result.values()).sort(newest), unavailable: Array.from(unavailable.values()).sort(newest) }
}

// A directory or provider can change between pointer-down and React committing the next render.
function currentWork(store: HelmxExternalStore, docKey: string, conversationId?: number) {
  const state = store.getState()
  const { auth, live, groupedUi } = state
  if (!auth.authenticated || !auth.sseConnected) return
  const sources = directorySources(groupedUi.sidebarItems, live.plugins)
  const directories = sources.flatMap(({ item, key }) => readConversationDirectory(item, live.pluginDocs[key], store.getLocale()) ?? [])
  if (directories.length !== sources.length) return
  if (!trackingSources(groupedUi.pluginSlots, live.plugins).has(docKey)) return
  return trackedWork(store, {
    docs: { [docKey]: live.pluginDocs[docKey] }, directories, conversationId, global: globalWork(state, conversationId),
    trees: selectAttentionTrees(state), asks: state.pendingAsksByConv, active: collectEnabledPluginIds(live.plugins),
  })
}
