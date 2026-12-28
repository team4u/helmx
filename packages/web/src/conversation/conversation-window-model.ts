/** Keep-alive conversation window LRU model & hidden-Activity dirty-sink context. */
import { createContext, useContext } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { latestWindowUse, trimWindows } from '../lib/window-retention.js'
import type { ComposerDirtySnapshot } from './composer-dirty.js'

export interface ConversationWindowEntry {
  conversationId: number
  lastUsedAt: number
}

export const DEFAULT_CONVERSATION_WINDOW_LIMIT = 16

export function busyConversationIds(
  windows: readonly ConversationWindowEntry[],
  readSummary: (id: number) => ConversationSummary | undefined,
): ReadonlySet<number> {
  const busy = new Set<number>()
  for (const { conversationId } of windows) {
    const summary = readSummary(conversationId)
    if (summary && (summary.status === 'working' || summary.status === 'blocked' || summary.pendingAskCount > 0)) busy.add(conversationId)
  }
  return busy
}

export function touchConversationWindows(
  windows: readonly ConversationWindowEntry[],
  activeConversationId: number,
  limit: number,
  busyIds?: ReadonlySet<number>,
  dirtyIds: readonly number[] = [],
): readonly ConversationWindowEntry[] {
  const latestUse = latestWindowUse(windows)
  const index = windows.findIndex((window) => window.conversationId === activeConversationId)
  if (windows[index]?.lastUsedAt === latestUse && windows.length <= limit) return windows
  const entry = { conversationId: activeConversationId, lastUsedAt: latestUse + 1 }
  const next = windows.slice()
  next[index === -1 ? windows.length : index] = entry
  return trimWindows(next, limit, (window) => window === entry || dirtyIds.includes(window.conversationId) ? 'protected' : busyIds?.has(window.conversationId) ? 'busy' : 'idle')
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
