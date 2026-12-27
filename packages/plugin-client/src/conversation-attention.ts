import type { ConversationTracking } from '@helmx/protocol/browser'
import { createContext, useContext, useSyncExternalStore } from 'react'
import { NOOP_UNSUBSCRIBE, UNDEFINED_SNAPSHOT } from './internal/hooks.js'

/** Visible execution tree in the current conversation's scope. No inference about a specific dispatch. */
export interface ConversationAttention {
  readonly hasRunning: boolean
  readonly hasWaiting: boolean
  readonly hasError: boolean
  readonly hasUnread: boolean
  readonly tracking?: ConversationTracking
  /** Ordered by urgency, then recency. No message content is retained. */
  readonly targets: readonly {
    readonly conversationId: number
    readonly askId?: string
    readonly reason: 'question' | 'blocked' | 'error'
    /** Creation of the direct child that owns the branch, or start of a request on the root. */
    readonly since: number
  }[]
}

const inactive = () => NOOP_UNSUBSCRIBE

type Snapshot = ReadonlyMap<number, ConversationAttention>
export const ConversationAttentionContext = createContext<{
  subscribe(listener: () => void): () => void
  getSnapshot(): Snapshot | undefined
} | undefined>(undefined)

/** For a single root, null denotes an unverified scope. Undefined means no provider. */
export function useConversationAttention(): Snapshot | undefined
export function useConversationAttention(rootId: number | null): ConversationAttention | null | undefined
export function useConversationAttention(rootId?: number | null) {
  const store = useContext(ConversationAttentionContext)
  const read = () => rootId === undefined ? store?.getSnapshot() : rootId === null || !store ? undefined : store.getSnapshot()?.get(rootId) ?? null
  return useSyncExternalStore(store && rootId !== null ? store.subscribe : inactive, read, UNDEFINED_SNAPSHOT)
}
