import { useLayoutEffect, useMemo, type ReactNode } from 'react'
import { createStore } from 'zustand/vanilla'
import { ConversationAttentionContext, type ConversationAttention } from '@helmx/plugin-client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { MAX_ANCESTRY_DEPTH } from '../conversation/ancestry-model.js'
import { conversationIndex } from '../lib/conversation-index.js'
import { useAuthenticated, usePluginCatalogReady, useSseConnected } from '../lib/store-context.js'
import { unreadCompletion } from '../shell/conversation-status-model.js'
import { conversationRootFilter } from './conversation-groups.js'
import { ConversationActivityContext, useConversationActivity, type ConversationActivity } from './use-conversation-activity.js'

type Snapshot = ReadonlyMap<number, ConversationAttention> | undefined

type Targets = ConversationAttention['targets']
const empty: Targets = []

function sameTargets(a: Targets, b: Targets) {
  return a.length === b.length && a.every((target, index) => {
    const other = b[index]!
    return target.reason === other.reason && target.since === other.since && target.askId === other.askId && target.conversationId === other.conversationId
  })
}

// A child can spawn new descendants long after its parent's turn ended.
function branchStart(rootId: number, members: readonly ConversationSummary[], source: ConversationSummary) {
  let node: ConversationSummary | undefined = source
  for (let depth = 0; node && depth < MAX_ANCESTRY_DEPTH; depth++) {
    if (node.parentConversationId === rootId) return node.createdAt
    if (node.parentConversationId === undefined) break
    node = conversationIndex(members).get(node.parentConversationId)
  }
}

function snapshot({ scope, directories, directoryIssue, trees, tracking, viewed, pending, ready }: ConversationActivity, previous: Snapshot): Snapshot {
  if (!ready || !scope?.conversation || scope.id !== scope.rootId || directoryIssue) return
  const include = conversationRootFilter(scope.project, directories)
  const next = new Map<number, ConversationAttention>()
  let changed = false
  for (const tree of trees) {
    if (include && !include(tree.root) || !scope.project && tree.root.hasGroupMembership) continue
    const { id } = tree.root
    const items = pending(tree)
    const targets = items.length ? items.flatMap(({ kind, source, ask, at, tracked }) => {
      // A work reminder is not an event from the current execution.
      if (tracked) return []
      const since = source.id === id ? ask?.createdAt ?? source.pendingAskSince ?? at : branchStart(id, tree.members, source)
      return since === undefined ? [] : { reason: kind, conversationId: source.id, askId: ask?.id, since }
    }) : empty
    const old = previous?.get(id)
    const followUp = tracking.get(id)
    const hasUnread = unreadCompletion(tree.root, viewed)
    const hasWaiting = tree.hasWaiting || !!tree.trackedAttention
    if (old && old.hasRunning === tree.hasMachineActive && old.hasError === tree.hasError && old.hasWaiting === hasWaiting
      && old.hasUnread === hasUnread && old.tracking === followUp && sameTargets(old.targets, targets)) {
      next.set(id, old)
      continue
    }
    changed = true
    next.set(id, { tracking: followUp, hasUnread, hasWaiting, hasRunning: tree.hasMachineActive, hasError: tree.hasError, targets })
  }
  if (!next.has(scope.rootId)) return
  return !changed && next.size === previous?.size ? previous : next
}

/** Only the changes button consumes raw inputs. Plugins subscribe to stable tree facts, never progress text. */
export function ConversationAttentionHost({ conversationId, children }: { conversationId?: number; children: ReactNode }) {
  const activity = useConversationActivity(conversationId)
  const authenticated = useAuthenticated()
  const connected = useSseConnected()
  const catalog = usePluginCatalogReady()
  const store = useMemo(() => {
    const { getState, setState, subscribe } = createStore<Snapshot>(() => undefined)
    return { getSnapshot: getState, setState, subscribe }
  }, [conversationId])
  useLayoutEffect(() => {
    store.setState(authenticated && connected && catalog ? snapshot(activity, store.getSnapshot()) : undefined, true)
  }, [store, authenticated, connected, catalog, activity])
  return <ConversationAttentionContext.Provider value={store}>
    <ConversationActivityContext.Provider value={activity}>{children}</ConversationActivityContext.Provider>
  </ConversationAttentionContext.Provider>
}
