import {
  isConversationArchived, isPlainObject, isValidCoreOwnerId, openConversationWork,
  type AskSpec, type ConversationSummary, type DraftScope, type TrackedConversationWork,
} from '@helmx/protocol/browser'
import { canUseAssistant } from '../assistant/personal.js'
import { askDraftKey } from '../conversation/ask-dock/ask-drafts.js'
import type { HelmxExternalStore, HelmxZustandState } from '../lib/helmx-store.js'
import type { AttentionTreeAggregate } from '../shell/attention-model.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { selectAttentionTrees } from '../shell/use-attention-indicator.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { projectOf, readConversationDirectory, withTrackedGroupMemberships, type ConversationDirectory } from './conversation-groups.js'
import type { PendingRequests } from './tree-attention.js'
import { directorySources } from './use-conversation-grouping.js'
import { trackingSources } from './use-conversation-tracking.js'

export interface TrackedWork extends Pick<TrackedConversationWork, 'submissionId' | 'resultEntryId' | 'summary' | 'sourceConversationId' | 'requiresUser' | 'executionFailed'> {
  key: string
  workId: string
  title: string
  phase: string
  updatedAt: number
  target: ConversationSummary
  source: ConversationSummary
  ownerConversationId?: number
  crossScope: boolean
  ask?: AskSpec
  // Project changes can show the original request without prompting every composer in the project.
  projectAsk?: AskSpec
  isCurrent: () => boolean
}

interface WorkInputs {
  docs: Readonly<Record<string, unknown>>
  byRoot: ReadonlyMap<number, AttentionTreeAggregate>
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
export function trackedWork(store: HelmxExternalStore, { docs, byRoot, directories, asks, active, conversationId, global }: WorkInputs) {
  const result = new Map<string, TrackedWork>()
  const submissions = new Map<string, string | null>()
  const unavailable = new Map<string, Pick<TrackedConversationWork, 'workId' | 'title' | 'sourceConversationId' | 'ownerConversationId' | 'targetConversationId' | 'phase' | 'updatedAt'> & { key: string }>()
  const { summaryById } = store.getState()
  const viewer = !global && conversationId !== undefined
    ? projectOf(directories, resolveNotificationRootId(summaryById, conversationId)) : undefined
  const inProject = (scope?: DraftScope) => !!scope && viewer?.directory.pluginId === scope.pluginId && viewer.group?.id === scope.id
  for (const [docKey, doc] of Object.entries(docs)) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) continue
    for (const work of openConversationWork(doc, directories, summaryById)) {
      const owner = work.ownerConversationId
      const targetId = work.targetConversationId
      const targetScope = work.scope ?? work.targetScope
      const key = JSON.stringify([docKey, work.workId])
      // Scope filtering must not make an ambiguous assignment look unique.
      if (work.submissionId && ['active', 'waiting', 'blocked'].includes(work.phase)) {
        const claim = `${targetId}/${work.submissionId}`
        submissions.set(claim, submissions.has(claim) && submissions.get(claim) !== key ? null : key)
      }
      const direct = global || conversationId === owner || conversationId === targetId
      if (!direct && !inProject(targetScope) && !inProject(work.ownerScope)) continue
      const tree = byRoot.get(targetId)
      const target = tree?.root ?? summaryById.get(targetId)
      if (!tree) {
        // Archived roots still have summaries. Never expose their old requests or links.
        if (target ? isConversationArchived(target) : ['blocked', 'uncertain', 'review'].includes(work.phase)) {
          const { workId, title, targetConversationId, phase, updatedAt } = work
          unavailable.set(key, { key, sourceConversationId: work.sourceConversationId, ownerConversationId: owner, workId, title, targetConversationId, phase, updatedAt })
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
        executionFailed: work.executionFailed, requiresUser: work.requiresUser,
        crossScope: !!work.targetScope || !!work.sourceScope || (targetScope ? !inProject(targetScope) : !!viewer),
        summary: work.summary, sourceConversationId: work.sourceConversationId, submissionId: work.submissionId, resultEntryId: work.resultEntryId,
        ownerConversationId: owner, ...(direct ? { ask } : { projectAsk: ask }),
        isCurrent: () => {
          const current = currentWork(store, docKey, directories, conversationId)?.work.find(item => item.key === key)
          const request = direct ? current?.ask : current?.projectAsk
          return !!ask && !!request && current?.target.id === targetId && current.ownerConversationId === owner
            && askDraftKey(request) === askDraftKey(ask)
        },
      })
    }
  }
  for (const item of result.values()) {
    if (item.submissionId && submissions.get(`${item.target.id}/${item.submissionId}`) !== item.key) item.submissionId = undefined
  }
  const newest = (a: { updatedAt: number; key: string }, b: { updatedAt: number; key: string }) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key)
  return { work: Array.from(result.values()).sort(newest), unavailable: Array.from(unavailable.values()).sort(newest) }
}

// A directory or provider can change between pointer-down and React committing the next render.
function currentWork(store: HelmxExternalStore, docKey: string, verified: readonly ConversationDirectory[], conversationId?: number) {
  const state = store.getState()
  const { auth, live, groupedUi } = state
  if (!auth.authenticated || !auth.sseConnected) return
  const sources = directorySources(groupedUi.sidebarItems, live.plugins)
  const directories = sources.flatMap(({ item, key }) => readConversationDirectory(item, live.pluginDocs[key], store.getLocale()) ?? [])
  if (directories.length !== sources.length) return
  const scoped = directories.map(directory => {
    const source = verified.find(item => item.key === directory.key && item.membership?.snapshot === directory.membership?.snapshot)
    return source && directory.membership ? source : withTrackedGroupMemberships(directory, state.trackedGroupMemberships)
  })
  if (!trackingSources(groupedUi.pluginSlots, live.plugins).has(docKey)) return
  return trackedWork(store, {
    docs: { [docKey]: live.pluginDocs[docKey] }, directories: scoped, conversationId, global: globalWork(state, conversationId),
    byRoot: new Map(selectAttentionTrees(state).map(tree => [tree.root.id, tree])), asks: state.pendingAsksByConv, active: collectEnabledPluginIds(live.plugins),
  })
}
