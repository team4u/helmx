/** Keep-alive conversation window LRU model & hidden-Activity dirty-sink context. */
import { createContext, useContext } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { latestWindowUse, trimWindows } from '../lib/window-retention.js'
import type { ComposerDirtySnapshot } from './conversation-stores.js'

export interface ConversationWindowEntry {
  conversationId: number
  lastUsedAt: number
}

export const DEFAULT_CONVERSATION_WINDOW_LIMIT = 16

export function busyConversationIds(conversations: readonly ConversationSummary[]): ReadonlySet<number> {
  return new Set(conversations.filter((c) => c.status === 'working' || c.status === 'blocked' || c.pendingAskCount > 0).map((c) => c.id))
}

export function touchConversationWindows(
  windows: readonly ConversationWindowEntry[],
  activeConversationId: number,
  limit: number,
  busyIds?: ReadonlySet<number>,
  retained?: ReadonlySet<string>,
): readonly ConversationWindowEntry[] {
  const latestUse = latestWindowUse(windows)
  const index = windows.findIndex((window) => window.conversationId === activeConversationId)
  if (windows[index]?.lastUsedAt === latestUse && windows.length <= limit) return windows
  const entry = { conversationId: activeConversationId, lastUsedAt: latestUse + 1 }
  const next = windows.slice()
  next[index === -1 ? windows.length : index] = entry
  return trimWindows(next, limit, (window) => window === entry || retained?.has(`c/${window.conversationId}`) ? 'protected' : busyIds?.has(window.conversationId) ? 'busy' : 'idle')
}

export function pruneConversationWindows(
  windows: ReadonlyArray<ConversationWindowEntry>,
  existingIds: ReadonlySet<number>,
): ReadonlyArray<ConversationWindowEntry> {
  const kept = windows.filter((w) => existingIds.has(w.conversationId))
  return kept.length === windows.length ? windows : kept
}

export type ConversationDirtySink = {
  current: ComposerDirtySnapshot | null
  publish?: (snapshot: ComposerDirtySnapshot) => void
  forms?: Map<string, boolean>
  isHidden?: boolean
}

export const ConversationDirtySinkContext = createContext<ConversationDirtySink | null>(null)
export const useConversationDirtySink = (): ConversationDirtySink | null => useContext(ConversationDirtySinkContext)
