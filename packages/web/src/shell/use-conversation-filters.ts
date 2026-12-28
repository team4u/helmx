import { useCallback, useRef } from 'react'
import { useIsomorphicLayoutEffect, usePersistedState } from '@helmx/ui'

interface Filters { q: string; profile: string }
const empty = { q: '', profile: '' }

export function useConversationFilters() {
  const [saved, save] = usePersistedState<Filters>('sidebar-conversation-filters', empty, {
    tier: 'session',
    parse: value => value && typeof value === 'object' && 'q' in value && typeof value.q === 'string' &&
      'profile' in value && typeof value.profile === 'string' ? { q: value.q, profile: value.profile } : undefined,
  })
  return {
    search: saved.q, profileId: saved.profile,
    setSearch: (q: string) => save(prev => ({ ...prev, q })),
    setProfileId: (profile: string) => save(prev => ({ ...prev, profile })),
    clearFilters: () => save(empty),
  }
}

export function useSidebarFilterPanel() {
  const [filterOpen, setFilterOpen] = usePersistedState('sidebar-conversation-filters-open', false, {
    tier: 'session', parse: v => typeof v === 'boolean' ? v : undefined,
  })
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const filterToggleRef = useRef<HTMLButtonElement | null>(null)
  const focusRequested = useRef(false)
  const focusToggle = useCallback(() => filterToggleRef.current?.focus({ preventScroll: true }), [])
  const toggleFilters = () => {
    focusRequested.current = !filterOpen
    setFilterOpen(!filterOpen)
    if (filterOpen) focusToggle()
  }
  useIsomorphicLayoutEffect(() => {
    if (filterOpen && focusRequested.current) searchInputRef.current?.focus()
    focusRequested.current = false
  }, [filterOpen])
  return { filterOpen, setFilterOpen, searchInputRef, filterToggleRef, focusToggle, toggleFilters }
}
