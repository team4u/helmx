import { createContext, useContext, useSyncExternalStore } from 'react'
import { NOOP_UNSUBSCRIBE, UNDEFINED_SNAPSHOT } from './internal/hooks.js'

/** Visible execution tree in the current conversation's scope. No inference about a specific dispatch. */
export interface ConversationAttention {
  readonly hasRunning: boolean
  readonly hasWaiting: boolean
  readonly hasError: boolean
  readonly hasUnread: boolean
  readonly following: boolean
  readonly target?: { readonly conversationId: number; readonly askId?: string; readonly reason: 'question' | 'blocked' | 'error' }
}

type Snapshot = ReadonlyMap<number, ConversationAttention>
export const ConversationAttentionContext = createContext<{
  subscribe(listener: () => void): () => void
  getSnapshot(): Snapshot | undefined
} | undefined>(undefined)

/** An unavailable scope or missing root cannot establish inactivity. */
export function useConversationAttention(): Snapshot | undefined
export function useConversationAttention(rootId: number | null): ConversationAttention | undefined
export function useConversationAttention(rootId?: number | null) {
  const store = useContext(ConversationAttentionContext)
  const read = () => rootId === undefined ? store?.getSnapshot() : rootId === null ? undefined : store?.getSnapshot()?.get(rootId)
  return useSyncExternalStore(store && rootId !== null ? store.subscribe : () => NOOP_UNSUBSCRIBE, read, UNDEFINED_SNAPSHOT)
}
