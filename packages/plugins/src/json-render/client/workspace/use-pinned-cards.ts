/**
 * `usePinnedCards`: per-conversation pinned-card store backed by `usePersistedState`.
 *
 * Scope is `conv:<id>` (durable `local` tier) so entries are isolated per conversation and garbage
 * collected by the host when the conversation is deleted. Falls back to component state when no
 * conversation is in context (never persists to an unscoped global bucket).
 */
import { useCallback, useMemo } from 'react'
import { usePersistedState } from '@helmx/ui'
import {
  PINNED_CARDS_MAX_BYTES, PINNED_CARDS_PERSIST_KEY, createPinnedCardEntry, parsePersistedPinnedCards, pinnedCardsEqual, removePinnedCard, upsertPinnedCard,
  type PinnedCardEntry,
} from './pinned-model.ts'

export interface PinnedCardsStore {
  entries: readonly PinnedCardEntry[]
  isPinned: (id: string) => boolean
  pin: (input: {
    id: string; title: string; code: string
    params: Readonly<Record<string, unknown>> | undefined
    /** Safe `$state` keys bound by controls in the spec; only these are persisted (undefined = keep all safe scalars). */
    bindKeys?: ReadonlySet<string>
  }) => void
  unpin: (id: string) => void
  saveParams: (id: string, params: Readonly<Record<string, unknown>>) => void
}

export function usePinnedCards(conversationId: number | undefined, now: () => number = () => Date.now()): PinnedCardsStore {
  const scoped = conversationId !== undefined
  const [entries, setEntries] = usePinnedCardsState(scoped ? conversationId : undefined)

  const pin = useCallback<PinnedCardsStore['pin']>((input) => {
    const entry = createPinnedCardEntry({ ...input, conversationId, createdAt: now() })
    setEntries((prev) => upsertPinnedCard(prev, entry))
  }, [conversationId, now, setEntries])

  const unpin = useCallback((id: string) => {
    setEntries((prev) => removePinnedCard(prev, id))
  }, [setEntries])

  const saveParams = useCallback((id: string, params: Readonly<Record<string, unknown>>) => {
    setEntries((prev) => prev.map((e) => (e.id === id ? { ...e, params: createPinnedCardEntry({ id: e.id, title: e.title, code: e.code, params, conversationId: e.conversationId, createdAt: e.createdAt }).params } : e)))
  }, [setEntries])

  const isPinned = useCallback((id: string) => entries.some((e) => e.id === id), [entries])

  return useMemo<PinnedCardsStore>(() => ({ entries, isPinned, pin, unpin, saveParams }), [entries, isPinned, pin, unpin, saveParams])
}

function usePinnedCardsState(conversationId: number | undefined): readonly [readonly PinnedCardEntry[], (next: (prev: readonly PinnedCardEntry[]) => readonly PinnedCardEntry[]) => void] {
  const scopeKey = conversationId !== undefined ? `conv:${conversationId}` : undefined
  // Byte budget matches the model so the store never silently drops the whole list for exceeding its default quota.
  const [entries, setEntries] = usePersistedState<readonly PinnedCardEntry[]>(PINNED_CARDS_PERSIST_KEY, [], {
    tier: 'local', scopeKey, enabled: conversationId !== undefined, parse: parsePersistedPinnedCards, maxBytes: PINNED_CARDS_MAX_BYTES,
  })
  const set = useCallback((next: (prev: readonly PinnedCardEntry[]) => readonly PinnedCardEntry[]) => {
    setEntries((prev) => {
      const resolved = parsePersistedPinnedCards(prev) ?? []
      const nextValue = next(resolved)
      return pinnedCardsEqual(resolved, nextValue) ? resolved : nextValue
    })
  }, [setEntries])
  return [entries, set]
}
