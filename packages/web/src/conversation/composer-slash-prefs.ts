import type { SlashMenuItem } from '../lib/commands-model.js'
import { useCallback, useMemo } from 'react'
import { usePersistedState } from '@helmx/ui'

const COMPOSER_SLASH_FAVORITES_KEY = 'composer-slash-favorites' as const
const COMPOSER_SLASH_RECENT_KEY = 'composer-slash-recent' as const
const COMPOSER_PINNED_ACTIONS_KEY = 'composer-pinned-actions' as const
const MAX_SLASH_FAVORITES = 24
const MAX_SLASH_RECENT = 8
const MAX_PINNED_ACTIONS = 8

interface SlashMenuPrefs {
  readonly favoriteIds: ReadonlyArray<string>
  readonly recentIds: ReadonlyArray<string>
}
type SlashSectionKind = 'favorites' | 'recent' | 'all'
interface SlashMenuSection<T extends SlashMenuItem = SlashMenuItem> {
  readonly kind: SlashSectionKind
  readonly items: T[]
}

function parseSlashIdList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return []
  const ids = new Set<string>()
  for (const entry of raw) {
    if (ids.size >= Math.trunc(max)) break
    const id = typeof entry === 'string' && entry.trim()
    if (id && id.length <= 256) ids.add(id)
  }
  return [...ids]
}

function toggleSlashId(list: ReadonlyArray<string>, id: string, max: number): string[] {
  const trimmed = id.trim()
  if (trimmed === '') return [...list]
  return list.includes(trimmed) ? list.filter((i) => i !== trimmed) : [trimmed, ...list].slice(0, max)
}

function pushRecentSlashId(list: ReadonlyArray<string>, id: string, max: number = MAX_SLASH_RECENT): string[] {
  const trimmed = id.trim()
  return trimmed === '' ? [...list] : [trimmed, ...list.filter((i) => i !== trimmed)].slice(0, max)
}

function isSubsequence(haystack: string, needle: string): boolean {
  let pos = 0
  for (let i = 0; i < needle.length; i += 1) {
    const idx = haystack.indexOf(needle[i]!, pos)
    if (idx === -1) return false
    pos = idx + 1
  }
  return true
}

function scoreSlashItem(item: SlashMenuItem, tokens: readonly string[], favorites: ReadonlySet<string>, recent: ReadonlyMap<string, number>): number {
  const label = item.label.toLowerCase()
  const id = item.id.toLowerCase()
  const labelClean = label.startsWith('/') ? label.slice(1) : label
  const idClean = id.startsWith('/') ? id.slice(1) : id
  const search = item.searchText?.toLowerCase() ?? ''
  const hint = item.hint?.toLowerCase() ?? ''
  let minScore = Infinity
  let totalScore = 0
  for (const tok of tokens) {
    const s = labelClean.startsWith(tok) || idClean.startsWith(tok) || label.startsWith(tok) ? 400
      : label.includes(tok) || id.includes(tok) || search.includes(tok) ? 300
      : hint.includes(tok) ? 200
      : isSubsequence(labelClean, tok) || isSubsequence(idClean, tok) || isSubsequence(search, tok) ? 100
      : 0
    if (s === 0) return 0
    if (s < minScore) minScore = s
    totalScore += s
  }
  const recentIdx = recent.get(item.id)
  const boost = (favorites.has(item.id) ? 30 : 0) + (recentIdx !== undefined ? Math.max(1, 15 - recentIdx) : 0)
  return minScore + Math.floor(totalScore / (tokens.length * 10)) + boost
}

function pickSlashItems<T extends SlashMenuItem>(byId: ReadonlyMap<string, T>, ids: readonly string[], used = new Set<string>()) {
  const picked: T[] = []
  for (const id of ids) {
    const item = byId.get(id)
    if (item && !used.has(id)) {
      used.add(id)
      picked.push(item)
    }
  }
  return picked
}

export function partitionSlashMenuItems<T extends SlashMenuItem>(
  items: ReadonlyArray<T>,
  query: string,
  prefs: SlashMenuPrefs,
): { sections: SlashMenuSection<T>[]; flat: T[] } {
  const normalized = query.trim()
  if (normalized !== '') {
    const tokens = normalized.toLowerCase().split(/\s+/)
    const favSet = new Set(prefs.favoriteIds)
    const recentRank = new Map(prefs.recentIds.map((id, i) => [id, i] as const))
    const flat = items
      .map(item => ({ item, score: scoreSlashItem(item, tokens, favSet, recentRank) }))
      .filter((e) => e.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((e) => e.item)
    return { sections: flat.length > 0 ? [{ kind: 'all', items: flat }] : [], flat }
  }
  if (!prefs.favoriteIds.length && !prefs.recentIds.length) {
    const flat = [...items]
    return { sections: flat.length ? [{ kind: 'all', items: flat }] : [], flat }
  }
  const byId = new Map(items.map((item) => [item.id, item] as const))
  const used = new Set<string>()
  const sections: SlashMenuSection<T>[] = [
    { kind: 'favorites', items: pickSlashItems(byId, prefs.favoriteIds, used) },
    { kind: 'recent', items: pickSlashItems(byId, prefs.recentIds, used) },
    { kind: 'all', items: items.filter(item => !used.has(item.id)) },
  ]
  return { sections: sections.filter(section => section.items.length), flat: sections.flatMap(section => section.items) }
}

export function resolvePinnedQuickActions<T extends SlashMenuItem>(
  items: ReadonlyArray<T>,
  pinnedIds: ReadonlyArray<string>,
): T[] {
  if (pinnedIds.length === 0 || items.length === 0) return []
  const byId = new Map(items.map((item) => [item.id, item] as const))
  return pickSlashItems(byId, pinnedIds)
}

export type UseComposerSlashPrefsResult = ReturnType<typeof useComposerSlashPrefs>

const EMPTY_IDS: string[] = []
const idListOptions = (max: number) => ({ tier: 'local' as const, parse: (raw: unknown) => parseSlashIdList(raw, max) })
const favoriteOptions = idListOptions(MAX_SLASH_FAVORITES)
const recentOptions = idListOptions(MAX_SLASH_RECENT)
const pinnedOptions = idListOptions(MAX_PINNED_ACTIONS)

export function useComposerSlashPrefs() {
  const [favoriteIds, setFavoriteIds] = usePersistedState(COMPOSER_SLASH_FAVORITES_KEY, EMPTY_IDS, favoriteOptions)
  const [recentIds, setRecentIds] = usePersistedState(COMPOSER_SLASH_RECENT_KEY, EMPTY_IDS, recentOptions)
  const [pinnedIds, setPinnedIds] = usePersistedState(COMPOSER_PINNED_ACTIONS_KEY, EMPTY_IDS, pinnedOptions)
  const toggleFavorite = useCallback((id: string) => setFavoriteIds((p) => toggleSlashId(p, id, MAX_SLASH_FAVORITES)), [setFavoriteIds])
  const recordRecent = useCallback((id: string) => setRecentIds((p) => pushRecentSlashId(p, id, MAX_SLASH_RECENT)), [setRecentIds])
  const togglePinned = useCallback((id: string) => setPinnedIds((p) => toggleSlashId(p, id, MAX_PINNED_ACTIONS)), [setPinnedIds])
  const unpin = useCallback((id: string) => setPinnedIds((p) => p.filter((i) => i !== id)), [setPinnedIds])
  return useMemo(
    () => ({ favoriteIds, recentIds, pinnedIds, toggleFavorite, recordRecent, togglePinned, unpin }),
    [favoriteIds, recentIds, pinnedIds, toggleFavorite, recordRecent, togglePinned, unpin],
  )
}
