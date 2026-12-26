import { useCallback, useMemo, useState } from 'react'
import { usePersistedState, type UiStateTier } from '@helmx/ui'

const EMPTY_SET: ReadonlySet<string> = new Set()
const EMPTY_ARR: string[] = []

const parseStringArray = (raw: unknown): string[] | undefined =>
  Array.isArray(raw) && raw.every((x): x is string => typeof x === 'string') ? raw : undefined

export function parsePositiveIntArray(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const ids = new Set<number>()
  for (const id of raw) {
    if (!Number.isSafeInteger(id) || id <= 0) return undefined
    ids.add(id)
  }
  return [...ids]
}

const EMPTY_IDS: number[] = []
export function useExpandedCards(key: string, scopeKey?: string) {
  const [ids, setIds] = usePersistedState(key, EMPTY_IDS, { tier: 'session', scopeKey, parse: parsePositiveIntArray })
  const expandedCardIds = useMemo(() => new Set(ids), [ids])
  const toggleCardExpanded = useCallback((id: number, expandOnly = false) => {
    setIds(prev => !prev.includes(id) ? [...prev, id] : expandOnly ? prev : prev.filter(x => x !== id))
  }, [setIds])
  return { expandedCardIds, toggleCardExpanded }
}

export interface UseCollapsibleGroupsOptions {
  persistKey?: string
  scopeKey?: string
  tier?: UiStateTier
}

export type UseCollapsibleGroupsResult = ReturnType<typeof useCollapsibleGroups>

export function useCollapsibleGroups(query: string, options?: UseCollapsibleGroupsOptions) {
  const { persistKey, scopeKey, tier = 'local' } = options ?? {}
  // Local groups follow the component even across UiStateScope changes.
  const local = useState(EMPTY_ARR)
  const persisted = usePersistedState(persistKey || 'collapsed-groups', EMPTY_ARR, { scopeKey, tier, enabled: !!persistKey, parse: parseStringArray })
  const [keys, setKeys] = persistKey ? persisted : local
  const [search, setSearch] = useState({ query: '', keys: EMPTY_ARR })
  const normalizedQuery = query.trim()
  const searchActive = normalizedQuery !== ''
  const visible = searchActive ? (search.query === normalizedQuery ? search.keys : EMPTY_ARR) : keys
  const activeCollapsedKeys = useMemo(() => visible.length ? new Set(visible) : EMPTY_SET, [visible])
  const toggleGroupCollapsed = useCallback((key: string) => {
    const toggle = (list: string[]) => list.includes(key) ? list.filter(k => k !== key) : [...list, key]
    if (!normalizedQuery) setKeys(toggle)
    else setSearch(prev => ({ query: normalizedQuery, keys: toggle(prev.query === normalizedQuery ? prev.keys : EMPTY_ARR) }))
  }, [normalizedQuery, setKeys])

  return { activeCollapsedKeys, toggleGroupCollapsed, searchActive, normalizedQuery }
}
