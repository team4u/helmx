import { useRef } from 'react'
import { useIsomorphicLayoutEffect, usePersistedState } from '@helmx/ui'
import { useStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'

interface Filters { q: string; profile: string }
const empty = { q: '', profile: '' }

function useSavedFilters(scopeKey?: string) {
  return usePersistedState<Filters>('conversation-filters', empty, {
    scopeKey, tier: 'session', enabled: !!scopeKey,
    parse: value => value && typeof value === 'object' && 'q' in value && typeof value.q === 'string' &&
      'profile' in value && typeof value.profile === 'string' ? { q: value.q, profile: value.profile } : undefined,
  })
}

// A fixed primary overview owns these two filters even while the mobile drawer is unmounted.
export function useRememberOverviewFilters(scopeKey: string | undefined, q: string, profile: string) {
  const [, save] = useSavedFilters(scopeKey)
  useIsomorphicLayoutEffect(() => {
    if (scopeKey) save(prev => prev.q === q && prev.profile === profile ? prev : { q, profile })
  }, [scopeKey, q, profile, save])
}

export function useConversationFilters(scopeKey: string, primary: ResolvedTarget) {
  const { setScreenParams } = useStoreActions()
  const [saved, save] = useSavedFilters(scopeKey)
  const params = primary.kind === 'overview' && primary.params?.fixed === '1' && primary.params.scope === scopeKey ? primary.params : undefined
  const { q = '', profile = '' } = params ?? saved
  const update = (next: Filters) => {
    if (params) setScreenParams({ q: next.q || undefined, profile: next.profile || undefined })
    else save(next)
  }
  return {
    search: q, profileId: profile,
    setSearch: (q: string) => update({ q, profile }),
    setProfileId: (profile: string) => update({ q, profile }),
    clearFilters: () => update(empty),
  }
}

export function useSidebarFilterPanel(scopeKey: string) {
  const [filterOpen, setFilterOpen] = usePersistedState('conversation-filters-open', false, {
    scopeKey, tier: 'session', parse: v => typeof v === 'boolean' ? v : undefined,
  })
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const filterToggleRef = useRef<HTMLButtonElement | null>(null)
  const focusRequested = useRef(false)
  const focusToggle = () => filterToggleRef.current?.focus({ preventScroll: true })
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
