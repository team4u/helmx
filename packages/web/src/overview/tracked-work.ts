import {
  isConversationArchived, isPlainObject, isValidCoreOwnerId,
  type AskSpec, type ConversationSummary, type ConversationTrackingDoc, type DraftScope,
} from '@helmx/protocol/browser'
import { canUseAssistant } from '../assistant/personal.js'
import { askDraftKey } from '../conversation/ask-dock/ask-drafts.js'
import type { HelmxExternalStore, HelmxZustandState } from '../lib/helmx-store.js'
import type { AttentionTreeAggregate } from '../shell/attention-model.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { selectAttentionTrees } from '../shell/use-attention-indicator.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { isIndependent, projectOf, readConversationDirectory, type ConversationDirectory } from './conversation-groups.js'
import type { PendingRequests } from './tree-attention.js'
import { directorySources } from './use-conversation-grouping.js'
import { trackingSources } from './use-conversation-tracking.js'

type Work = NonNullable<ConversationTrackingDoc['work']>[number] & {
  sourceScope?: DraftScope
  targetScope?: DraftScope
  ownerScope?: DraftScope
}
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0
const text = (value: unknown) => typeof value === 'string' && !!value.trim()
function isWork(row: unknown): row is Work {
  if (!isPlainObject(row)) return false
  const { ask } = row
  return text(row.workId) && positive(row.sourceConversationId) && positive(row.targetConversationId)
    && (row.ownerConversationId === undefined || positive(row.ownerConversationId))
    && text(row.title) && text(row.phase) && Number.isSafeInteger(row.updatedAt) && Number(row.updatedAt) >= 0
    && (ask === undefined || isPlainObject(ask) && positive(ask.conversationId) && text(ask.askId))
    && [row.scope, row.sourceScope, row.targetScope, row.ownerScope].every(scope =>
      scope === undefined || isPlainObject(scope) && text(scope.pluginId) && text(scope.id))
    && (!row.scope || !row.sourceScope && !row.targetScope)
    && (!row.ownerScope || positive(row.ownerConversationId))
}

export interface TrackedWork {
  key: string
  workId: string
  title: string
  phase: string
  updatedAt: number
  target: ConversationSummary
  source: ConversationSummary
  ownerConversationId?: number
  ask?: AskSpec
  // Project changes can show the original request without prompting every composer in the project.
  projectAsk?: AskSpec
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
  const viewer = !global && conversationId !== undefined
    ? projectOf(directories, resolveNotificationRootId(store.getState().summaryById, conversationId)) : undefined
  const inProject = (scope?: DraftScope) => !!scope && viewer?.directory.pluginId === scope.pluginId && viewer.group?.id === scope.id
  function matches(c: ConversationSummary, scope?: DraftScope) {
    if (!scope) return !c.hasGroupMembership && isIndependent(directories, c.id)
    return directories.some(d => {
      const group = d.byConversation.get(c.id)
      return d.pluginId === scope.pluginId && group?.id === scope.id && !group.archived
    })
  }
  let roots: Map<number, AttentionTreeAggregate> | undefined
  for (const [docKey, doc] of Object.entries(docs)) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation) || !Array.isArray(doc.work)) continue
    for (const work of doc.work) {
      if (!isWork(work) || work.phase === 'completed' || work.phase === 'cancelled') continue
      const owner = work.ownerConversationId
      const targetId = work.targetConversationId
      const targetScope = work.scope ?? work.targetScope
      const direct = global || conversationId === owner || conversationId === targetId
      if (!direct && !inProject(targetScope) && !inProject(work.ownerScope)) continue
      if (owner !== undefined) {
        const current = store.getConversationSummary(owner)
        if (!current || current.parentConversationId !== undefined || isConversationArchived(current) || !matches(current, work.ownerScope)) continue
      }
      roots ??= new Map(trees.map(tree => [tree.root.id, tree]))
      const tree = roots.get(targetId)
      const target = tree?.root ?? store.getConversationSummary(targetId)
      if (target && (target.parentConversationId !== undefined || !matches(target, targetScope))) continue
      const key = JSON.stringify([docKey, work.workId])
      if (!tree) {
        // Archived roots still have summaries. Never expose their old requests or links.
        if (target ? isConversationArchived(target) : ['blocked', 'uncertain', 'review'].includes(work.phase)) {
          const { workId, title, targetConversationId, phase, updatedAt } = work
          unavailable.set(key, { key, workId, title, targetConversationId, phase, updatedAt })
        }
        continue
      }
      const ref = work.ask
      const source = ref ? tree.members.find(c => c.id === ref.conversationId) : tree.root
      if (!source) continue
      const ask = ref && asks.get(source.id)?.find(a => a.status === 'pending' && a.conversationId === source.id && a.id === ref.askId)
      if (ref && (!ask || ask.ownerPluginId && !isValidCoreOwnerId(ask.ownerPluginId) && !active.has(ask.ownerPluginId))) continue
      if (!result.has(key)) result.set(key, {
        key, workId: work.workId, title: work.title, phase: work.phase, updatedAt: work.updatedAt, target: tree.root, source,
        ownerConversationId: owner, ...(direct ? { ask } : { projectAsk: ask }),
        isCurrent: () => {
          const current = currentWork(store, docKey, conversationId)?.work.find(item => item.key === key)
          const request = direct ? current?.ask : current?.projectAsk
          return !!ask && !!request && current?.target.id === targetId && current.ownerConversationId === owner
            && askDraftKey(request) === askDraftKey(ask)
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
