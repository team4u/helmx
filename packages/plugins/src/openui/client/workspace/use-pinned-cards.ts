import { usePersistedState } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { shellTr } from '../shell-copy.ts'
import {
  PINNED_CARDS_MAX_BYTES, PINNED_CARDS_PERSIST_KEY, containsCredential, createPinnedCardEntry, parsePersistedPinnedCards,
  pinnedCardsByteSize, upsertPinnedCard, type CardParams, type PinnedCardEntry,
} from './pinned-model.ts'

export function usePinnedCards(conversationId: number | undefined) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const [entries, setEntries] = usePersistedState<readonly PinnedCardEntry[]>(PINNED_CARDS_PERSIST_KEY, [], {
    tier: 'local', enabled: conversationId !== undefined, scopeKey: conversationId === undefined ? undefined : `conv:${conversationId}`,
    parse: (raw) => conversationId === undefined ? undefined : parsePersistedPinnedCards(raw, conversationId),
    maxBytes: PINNED_CARDS_MAX_BYTES,
  })
  const reject = (key: 'pinInvalid' | 'pinTooLarge' | 'pinSecret'): false => {
    ctx.notify(shellTr(locale, key), 'warning')
    return false
  }
  const pin = (input: { code: string; title: string; params: CardParams }): boolean => {
    if (conversationId === undefined) return false
    if (containsCredential(input.code) || containsCredential(input.title)) return reject('pinSecret')
    const entry = createPinnedCardEntry({ ...input, conversationId, createdAt: Date.now() })
    if (!entry) return reject('pinInvalid')
    if (pinnedCardsByteSize([entry]) > PINNED_CARDS_MAX_BYTES) return reject('pinTooLarge')
    setEntries((prev) => upsertPinnedCard(prev, entry))
    return true
  }
  const update = (id: string, changes: { title: string } | { params: CardParams }): boolean => {
    const current = entries.find((e) => e.id === id)
    if (!current) return false
    if ('title' in changes && containsCredential(changes.title)) return reject('pinSecret')
    const next = createPinnedCardEntry({ ...current, ...changes })
    if (!next) return reject('pinInvalid')
    const updated = entries.map((entry) => entry.id === id ? next : entry)
    // Editing a single pin must never evict other cards to make room for a longer field.
    if (pinnedCardsByteSize(updated) > PINNED_CARDS_MAX_BYTES) return reject('pinTooLarge')
    setEntries(updated)
    return true
  }
  return {
    entries, pin,
    unpin: (id: string) => setEntries((prev) => prev.filter((entry) => entry.id !== id)),
    rename: (id: string, title: string) => update(id, { title }),
    saveParams: (id: string, params: CardParams) => update(id, { params }),
  }
}
