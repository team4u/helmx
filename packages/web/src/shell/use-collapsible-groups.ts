import { useCallback, useMemo, useState } from 'react'
import { usePersistedState, type UiStateTier } from '@helmx/ui'

const EMPTY_SET: ReadonlySet<string> = new Set()
const EMPTY_ARR: string[] = []

const parseStringArray = (raw: unknown): string[] | undefined =>
  Array.isArray(raw) && raw.every((x): x is string => typeof x === 'string') ? raw : undefined

export function parsePositiveIntArray(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: number[] = []
  const seen = new Set<number>()
  for (const x of raw) {
    if (typeof x !== 'number' || !Number.isSafeInteger(x) || x <= 0) return undefined
    if (!seen.has(x)) {
      seen.add(x)
      out.push(x)
    }
  }
  return out
}

export interface UseCollapsibleGroupsOptions {
  persistKey?: string
  scopeKey?: string
  tier?: UiStateTier
}

export interface UseCollapsibleGroupsResult {
  activeCollapsedKeys: ReadonlySet<string>
  toggleGroupCollapsed: (groupKey: string) => void
  searchActive: boolean
  normalizedQuery: string
}

export function useCollapsibleGroups(query: string, options?: UseCollapsibleGroupsOptions): UseCollapsibleGroupsResult {
  const persistKey = options?.persistKey
  const shouldPersist = Boolean(persistKey)
  const [localKeys, setLocalKeys] = useState<string[]>(EMPTY_ARR)
  const [persistedKeys, setPersistedKeys] = usePersistedState<string[]>(
    shouldPersist ? persistKey! : '__unpersisted_collapsible_groups__',
    EMPTY_ARR,
    { scopeKey: options?.scopeKey, tier: options?.tier ?? 'local', enabled: shouldPersist, parse: parseStringArray },
  )
  const keyList = shouldPersist ? persistedKeys : localKeys
  const setKeyList = shouldPersist ? setPersistedKeys : setLocalKeys
  const collapsedGroups = useMemo<ReadonlySet<string>>(
    () => (keyList.length === 0 ? EMPTY_SET : new Set(keyList)),
    [keyList],
  )
  const [searchState, setSearchState] = useState<{ query: string; keys: Set<string> }>({ query: '', keys: new Set() })

  const normalizedQuery = query.trim()
  const searchActive = normalizedQuery !== ''
  const activeCollapsedKeys = useMemo<ReadonlySet<string>>(
    () => (searchActive ? (searchState.query === normalizedQuery ? searchState.keys : EMPTY_SET) : collapsedGroups),
    [searchActive, searchState, normalizedQuery, collapsedGroups],
  )

  const toggleGroupCollapsed = useCallback(
    (groupKey: string): void => {
      if (searchActive) {
        setSearchState((prev) => {
          const next = prev.query === normalizedQuery ? new Set(prev.keys) : new Set<string>()
          if (next.has(groupKey)) next.delete(groupKey)
          else next.add(groupKey)
          return { query: normalizedQuery, keys: next }
        })
        return
      }
      setKeyList((prev) => (prev.includes(groupKey) ? prev.filter((x) => x !== groupKey) : [...prev, groupKey]))
    },
    [searchActive, normalizedQuery, setKeyList],
  )

  return { activeCollapsedKeys, toggleGroupCollapsed, searchActive, normalizedQuery }
}
