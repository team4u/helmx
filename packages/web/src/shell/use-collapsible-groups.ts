/**
 * Shared search-aware section collapse hook used by ConversationOverview and SidebarConversationList.
 */
import { useCallback, useMemo, useState } from 'react'
import { usePersistedState, type UiStateTier } from '@helmx/ui'

const EMPTY_COLLAPSED_KEYS: ReadonlySet<string> = new Set()
const EMPTY_STRING_ARRAY: string[] = []

function parseStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === 'string')) {
    return undefined
  }
  return raw
}

/** Strict validator for persisted positive integer ID lists (e.g. expanded tree root IDs). */
export function parsePositiveIntArray(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: number[] = []
  const seen = new Set<number>()
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
      return undefined
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

export interface UseCollapsibleGroupsOptions {
  persistKey?: string
  tier?: UiStateTier
}

export interface UseCollapsibleGroupsResult {
  activeCollapsedKeys: ReadonlySet<string>
  toggleGroupCollapsed: (groupKey: string) => void
  searchActive: boolean
  normalizedQuery: string
}

/**
 * Manages section collapse keys while temporarily expanding matching sections
 * whenever a search query is active, without losing prior collapsed keys once
 * search is cleared. When `options.persistKey` is supplied, non-search collapsed
 * group keys persist through `@helmx/ui`'s `usePersistedState`.
 */
export function useCollapsibleGroups(
  query: string,
  options?: UseCollapsibleGroupsOptions,
): UseCollapsibleGroupsResult {
  const persistKey = options?.persistKey
  const shouldPersist = persistKey !== undefined && persistKey !== ''
  const [localCollapsedKeys, setLocalCollapsedKeys] = useState<string[]>(EMPTY_STRING_ARRAY)
  const [persistedCollapsedKeys, setPersistedCollapsedKeys] = usePersistedState<string[]>(
    shouldPersist ? persistKey : '__unpersisted_collapsible_groups__',
    EMPTY_STRING_ARRAY,
    {
      tier: options?.tier ?? 'local',
      enabled: shouldPersist,
      parse: parseStringArray,
    },
  )
  const collapsedKeyList = shouldPersist ? persistedCollapsedKeys : localCollapsedKeys
  const setCollapsedKeyList = shouldPersist ? setPersistedCollapsedKeys : setLocalCollapsedKeys
  const collapsedGroups = useMemo<ReadonlySet<string>>(
    () => (collapsedKeyList.length === 0 ? EMPTY_COLLAPSED_KEYS : new Set(collapsedKeyList)),
    [collapsedKeyList],
  )
  const [searchCollapseState, setSearchCollapseState] = useState<{ query: string; keys: Set<string> }>({
    query: '',
    keys: new Set(),
  })

  const normalizedQuery = query.trim()
  const searchActive = normalizedQuery !== ''

  const activeCollapsedKeys = useMemo<ReadonlySet<string>>(() => {
    if (searchActive) {
      return searchCollapseState.query === normalizedQuery ? searchCollapseState.keys : EMPTY_COLLAPSED_KEYS
    }
    return collapsedGroups
  }, [searchActive, searchCollapseState, normalizedQuery, collapsedGroups])

  const toggleGroupCollapsed = useCallback(
    (groupKey: string): void => {
      if (searchActive) {
        setSearchCollapseState((prev) => {
          const nextKeys = prev.query === normalizedQuery ? new Set(prev.keys) : new Set<string>()
          if (nextKeys.has(groupKey)) nextKeys.delete(groupKey)
          else nextKeys.add(groupKey)
          return { query: normalizedQuery, keys: nextKeys }
        })
        return
      }
      setCollapsedKeyList((prev) =>
        prev.includes(groupKey) ? prev.filter((item) => item !== groupKey) : [...prev, groupKey],
      )
    },
    [searchActive, normalizedQuery, setCollapsedKeyList],
  )

  return {
    activeCollapsedKeys,
    toggleGroupCollapsed,
    searchActive,
    normalizedQuery,
  }
}
