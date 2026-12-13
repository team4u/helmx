/**
 * Pure slash-menu fuzzy ranking, recent/favorite partitioning, pinned quick-action
 * resolution, and UiStateStore persistence hook (`tier: 'local'`, ID-only — never
 * stores prompt payloads and immediately drops disabled plugin items).
 *
 * Exports only pure functions, hooks, and TS types (Fast Refresh compliant).
 */
import { useCallback, useMemo } from 'react'
import { usePersistedState } from '@helmx/ui'
import type { SlashMenuItem } from '../lib/commands-model.js'

export const COMPOSER_SLASH_FAVORITES_KEY = 'composer-slash-favorites' as const
export const COMPOSER_SLASH_RECENT_KEY = 'composer-slash-recent' as const
export const COMPOSER_PINNED_ACTIONS_KEY = 'composer-pinned-actions' as const

export const MAX_SLASH_FAVORITES = 24
export const MAX_SLASH_RECENT = 8
export const MAX_PINNED_ACTIONS = 8

export interface SlashMenuPrefs {
  readonly favoriteIds: ReadonlyArray<string>
  readonly recentIds: ReadonlyArray<string>
}

export type SlashSectionKind = 'favorites' | 'recent' | 'all'

export interface SlashMenuSection<T extends SlashMenuItem = SlashMenuItem> {
  readonly kind: SlashSectionKind
  readonly items: T[]
}

/** Validate an untrusted persisted list of slash command / template / skill IDs. */
export function parseSlashIdList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return []
  const cap = Math.max(0, Math.trunc(max))
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (out.length >= cap) break
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed === '' || trimmed.length > 256 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function toggleSlashId(list: ReadonlyArray<string>, id: string, max: number): string[] {
  const trimmed = id.trim()
  if (trimmed === '') return [...list]
  if (list.includes(trimmed)) {
    return list.filter((item) => item !== trimmed)
  }
  return [trimmed, ...list].slice(0, max)
}

export function pushRecentSlashId(
  list: ReadonlyArray<string>,
  id: string,
  max: number = MAX_SLASH_RECENT,
): string[] {
  const trimmed = id.trim()
  if (trimmed === '') return [...list]
  const deduped = list.filter((item) => item !== trimmed)
  return [trimmed, ...deduped].slice(0, max)
}

function isSubsequence(haystack: string, needle: string): boolean {
  if (needle === '') return true
  let pos = 0
  for (let i = 0; i < needle.length; i += 1) {
    const idx = haystack.indexOf(needle[i]!, pos)
    if (idx === -1) return false
    pos = idx + 1
  }
  return true
}

function scoreSingleToken(item: SlashMenuItem, token: string): number {
  const labelLower = item.label.toLowerCase()
  const idLower = item.id.toLowerCase()
  const labelClean = labelLower.startsWith('/') ? labelLower.slice(1) : labelLower
  const idClean = idLower.startsWith('/') ? idLower.slice(1) : idLower
  const searchLower = item.searchText?.toLowerCase() ?? ''
  const hintLower = item.hint?.toLowerCase() ?? ''

  if (labelClean.startsWith(token) || idClean.startsWith(token) || labelLower.startsWith(token)) {
    return 400
  }
  if (
    labelLower.includes(token) ||
    idLower.includes(token) ||
    (searchLower !== '' && searchLower.includes(token))
  ) {
    return 300
  }
  if (hintLower !== '' && hintLower.includes(token)) {
    return 200
  }
  if (
    isSubsequence(labelClean, token) ||
    isSubsequence(idClean, token) ||
    (searchLower !== '' && isSubsequence(searchLower, token))
  ) {
    return 100
  }
  return 0
}

/**
 * Multi-token fuzzy scorer across label, id, searchText, and hint,
 * with a modest tie-breaker boost for favorited or recently used items.
 */
export function fuzzyScoreSlashItem(
  item: SlashMenuItem,
  query: string,
  favoriteSet?: ReadonlySet<string>,
  recentRank?: ReadonlyMap<string, number>,
): number {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter((t) => t !== '')
  if (tokens.length === 0) return 1

  let minScore = Infinity
  let totalScore = 0
  for (const token of tokens) {
    const s = scoreSingleToken(item, token)
    if (s === 0) return 0
    if (s < minScore) minScore = s
    totalScore += s
  }

  let boost = 0
  if (favoriteSet?.has(item.id)) boost += 30
  const recentIdx = recentRank?.get(item.id)
  if (recentIdx !== undefined) boost += Math.max(1, 15 - recentIdx)
  return minScore + Math.floor(totalScore / (tokens.length * 10)) + boost
}

/**
 * Filter & section slash items for CommandPopover:
 * - Non-empty query: multi-token fuzzy search sorted by match tightness + fav/recent tie-break.
 * - Empty query with no favorites/recents: returns a single `'all'` section (identical to flat list).
 * - Empty query with favorites/recents: groups into `favorites`, `recent` (disjoint), and `all` (remaining),
 *   returning both `sections` and aligned `flat` candidate list for keyboard navigation.
 */
export function partitionSlashMenuItems<T extends SlashMenuItem>(
  items: ReadonlyArray<T>,
  query: string,
  prefs: SlashMenuPrefs,
): { sections: SlashMenuSection<T>[]; flat: T[] } {
  const normalized = query.trim()
  const favoriteSet = new Set(prefs.favoriteIds)
  const recentRank = new Map<string, number>()
  prefs.recentIds.forEach((id, idx) => recentRank.set(id, idx))

  if (normalized !== '') {
    const scored: Array<{ item: T; score: number; index: number }> = []
    items.forEach((item, index) => {
      const score = fuzzyScoreSlashItem(item, normalized, favoriteSet, recentRank)
      if (score > 0) scored.push({ item, score, index })
    })
    scored.sort((a, b) => b.score - a.score || a.index - b.index)
    const flat = scored.map((entry) => entry.item)
    return {
      sections: flat.length > 0 ? [{ kind: 'all', items: flat }] : [],
      flat,
    }
  }

  if (prefs.favoriteIds.length === 0 && prefs.recentIds.length === 0) {
    const all = [...items]
    return {
      sections: all.length > 0 ? [{ kind: 'all', items: all }] : [],
      flat: all,
    }
  }

  const byId = new Map<string, T>()
  for (const item of items) byId.set(item.id, item)

  const used = new Set<string>()
  const favorites: T[] = []
  for (const id of prefs.favoriteIds) {
    const hit = byId.get(id)
    if (hit !== undefined && !used.has(id)) {
      used.add(id)
      favorites.push(hit)
    }
  }

  const recent: T[] = []
  for (const id of prefs.recentIds) {
    const hit = byId.get(id)
    if (hit !== undefined && !used.has(id)) {
      used.add(id)
      recent.push(hit)
    }
  }

  const rest = items.filter((item) => !used.has(item.id))
  const sections: SlashMenuSection<T>[] = []
  if (favorites.length > 0) sections.push({ kind: 'favorites', items: favorites })
  if (recent.length > 0) sections.push({ kind: 'recent', items: recent })
  if (rest.length > 0) sections.push({ kind: 'all', items: rest })
  return {
    sections,
    flat: [...favorites, ...recent, ...rest],
  }
}

/** Resolve live pinned quick actions from current in-scope slash items (no phantom items when plugins disable). */
export function resolvePinnedQuickActions<T extends SlashMenuItem>(
  items: ReadonlyArray<T>,
  pinnedIds: ReadonlyArray<string>,
): T[] {
  if (pinnedIds.length === 0 || items.length === 0) return []
  const byId = new Map<string, T>()
  for (const item of items) byId.set(item.id, item)
  const out: T[] = []
  const seen = new Set<string>()
  for (const id of pinnedIds) {
    if (seen.has(id)) continue
    const item = byId.get(id)
    if (item === undefined) continue
    seen.add(id)
    out.push(item)
  }
  return out
}

export interface UseComposerSlashPrefsResult {
  readonly favoriteIds: string[]
  readonly recentIds: string[]
  readonly pinnedIds: string[]
  readonly toggleFavorite: (id: string) => void
  readonly recordRecent: (id: string) => void
  readonly togglePinned: (id: string) => void
  readonly unpin: (id: string) => void
}

const EMPTY_IDS: string[] = []

export function useComposerSlashPrefs(): UseComposerSlashPrefsResult {
  const parseFav = useCallback((raw: unknown) => parseSlashIdList(raw, MAX_SLASH_FAVORITES), [])
  const parseRec = useCallback((raw: unknown) => parseSlashIdList(raw, MAX_SLASH_RECENT), [])
  const parsePin = useCallback((raw: unknown) => parseSlashIdList(raw, MAX_PINNED_ACTIONS), [])

  const [favoriteIds, setFavoriteIds] = usePersistedState<string[]>(
    COMPOSER_SLASH_FAVORITES_KEY,
    EMPTY_IDS,
    { tier: 'local', parse: parseFav },
  )
  const [recentIds, setRecentIds] = usePersistedState<string[]>(
    COMPOSER_SLASH_RECENT_KEY,
    EMPTY_IDS,
    { tier: 'local', parse: parseRec },
  )
  const [pinnedIds, setPinnedIds] = usePersistedState<string[]>(
    COMPOSER_PINNED_ACTIONS_KEY,
    EMPTY_IDS,
    { tier: 'local', parse: parsePin },
  )

  const toggleFavorite = useCallback(
    (id: string) => {
      setFavoriteIds((prev) => toggleSlashId(prev, id, MAX_SLASH_FAVORITES))
    },
    [setFavoriteIds],
  )
  const recordRecent = useCallback(
    (id: string) => {
      setRecentIds((prev) => pushRecentSlashId(prev, id, MAX_SLASH_RECENT))
    },
    [setRecentIds],
  )
  const togglePinned = useCallback(
    (id: string) => {
      setPinnedIds((prev) => toggleSlashId(prev, id, MAX_PINNED_ACTIONS))
    },
    [setPinnedIds],
  )
  const unpin = useCallback(
    (id: string) => {
      setPinnedIds((prev) => prev.filter((item) => item !== id))
    },
    [setPinnedIds],
  )

  return useMemo(
    () => ({
      favoriteIds,
      recentIds,
      pinnedIds,
      toggleFavorite,
      recordRecent,
      togglePinned,
      unpin,
    }),
    [favoriteIds, recentIds, pinnedIds, toggleFavorite, recordRecent, togglePinned, unpin],
  )
}
