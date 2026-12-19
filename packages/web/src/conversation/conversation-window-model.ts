/** Keep-alive conversation window LRU model & hidden-Activity dirty-sink context. */
import { createContext, useContext } from 'react'
import type { ComposerDirtySnapshot } from './conversation-stores.js'

export interface ConversationWindowEntry {
  conversationId: number
  lastUsedAt: number
}

export const DEFAULT_CONVERSATION_WINDOW_LIMIT = 16

export function touchConversationWindows(
  windows: ReadonlyArray<ConversationWindowEntry>,
  activeConversationId: number,
  limit: number,
  busyIds?: ReadonlySet<number>,
): Array<ConversationWindowEntry> {
  const now = (windows.length > 0 ? Math.max(...windows.map((w) => w.lastUsedAt)) : 0) + 1
  const next = windows.some((w) => w.conversationId === activeConversationId)
    ? windows.map((w) => (w.conversationId === activeConversationId ? { ...w, lastUsedAt: now } : w))
    : [...windows, { conversationId: activeConversationId, lastUsedAt: now }]
  while (next.length > limit) {
    let idleVictim = -1
    let busyVictim = -1
    for (let i = 0; i < next.length; i++) {
      const c = next[i]!
      if (c.conversationId === activeConversationId) continue
      if (busyIds?.has(c.conversationId)) {
        if (busyVictim === -1 || c.lastUsedAt < next[busyVictim]!.lastUsedAt) busyVictim = i
      } else if (idleVictim === -1 || c.lastUsedAt < next[idleVictim]!.lastUsedAt) {
        idleVictim = i
      }
    }
    const victim = idleVictim !== -1 ? idleVictim : busyVictim
    if (victim === -1) break
    next.splice(victim, 1)
  }
  return next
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
