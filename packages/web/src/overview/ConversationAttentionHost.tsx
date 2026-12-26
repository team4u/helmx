import { useLayoutEffect, useMemo, type ReactNode } from 'react'
import { createStore } from 'zustand/vanilla'
import { ConversationAttentionContext, type ConversationAttention } from '@helmx/plugin-client'
import { useAuthenticated, usePluginCatalogReady, useSseConnected } from '../lib/store-context.js'
import { conversationRootFilter } from './conversation-groups.js'
import { ConversationActivityContext, useConversationActivity, type ConversationActivity } from './use-conversation-activity.js'

type Snapshot = ReadonlyMap<number, ConversationAttention> | undefined

function snapshot({ scope, directories, directoryIssue, trees, tracking, viewed, pending, ready }: ConversationActivity, previous: Snapshot): Snapshot {
  if (!ready || !scope?.conversation || scope.id !== scope.rootId || directoryIssue) return
  const include = conversationRootFilter(scope.project, directories)
  const next = new Map<number, ConversationAttention>()
  let changed = false
  for (const tree of trees) {
    if (include && !include(tree.root) || !scope.project && tree.root.hasGroupMembership) continue
    const { id } = tree.root
    const first = pending(tree)[0]
    const target = first && {
      reason: first.kind, conversationId: first.source.id, askId: first.ask?.id,
      since: first.source.id === id ? first.ask?.createdAt ?? first.source.pendingAskSince ?? first.at : first.source.createdAt,
    }
    const old = previous?.get(id)
    const following = tracking.get(id) === 'open'
    const hasUnread = tree.members.some(c => c.status === 'done' && c.unread && !viewed.has(c.id))
    const hasWaiting = tree.hasWaiting || first?.kind === 'question' || first?.kind === 'blocked'
    if (old && old.hasRunning === tree.hasMachineActive && old.hasError === tree.hasError && old.hasWaiting === hasWaiting
      && old.hasUnread === hasUnread && old.following === following && old.target?.reason === target?.reason
      && old.target?.since === target?.since && old.target?.askId === target?.askId && old.target?.conversationId === target?.conversationId) {
      next.set(id, old)
      continue
    }
    changed = true
    next.set(id, { following, hasUnread, hasWaiting, hasRunning: tree.hasMachineActive, hasError: tree.hasError, target })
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
