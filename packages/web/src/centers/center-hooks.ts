import { useMemo, useState, type RefObject } from 'react'
import type { Profile } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect, usePersistedState } from '@helmx/ui'
import type { ModelCatalogDefaults } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import type { HelmxStoreActions } from '../lib/helmx-store.js'
import { isImeComposing } from '../lib/ime.js'
import { parseSearchQuery } from '../lib/persisted-view-state.js'
import { useHelmxSelector } from '../lib/store-context.js'
import type { ToastNotice } from '../lib/types.js'
import { buildCategoryPills, createCategoryTabParser } from '../ui/resource-center-model.js'

export const useOptionalModelDefaults = (): ModelCatalogDefaults | undefined =>
  useHelmxSelector((s) => s.catalog.modelDefaults, () => undefined)

export const useOptionalProfiles = (): Profile[] | undefined =>
  useHelmxSelector((s) => s.profilesSlice.profiles, () => undefined)

const paneScope = (isSplit: boolean) => isSplit ? 'split' : 'primary'

export function useCenterSearch(key: string, isSplit: boolean) {
  const [searchValue, onSearchChange] = usePersistedState(`${key}-query`, '', {
    tier: 'session', scopeKey: paneScope(isSplit), parse: parseSearchQuery,
  })
  return { searchValue, onSearchChange }
}

/** The ordered counts define the visible tabs and the only valid persisted selections. */
export function useCenterFilters<K extends string>(
  isSplit: boolean, key: string, tabKey: string,
  counts: Record<K | 'all', number>, getLabel: (key: K | 'all') => string,
) {
  type Tab = K | 'all'
  const tabs = Object.keys(counts) as Tab[]
  const parseTab = createCategoryTabParser(tabs)
  const search = useCenterSearch(key, isSplit)
  const [categoryTab, setCategoryTab] = usePersistedState<Tab>(`${key}-${tabKey}`, 'all', {
    tier: 'local', scopeKey: paneScope(isSplit), parse: parseTab,
  })
  return {
    query: search.searchValue, categoryTab,
    resourceProps: {
      ...search, categories: buildCategoryPills(tabs, getLabel, counts), activeCategory: categoryTab,
      onCategoryChange: (value: string) => {
        const tab = parseTab(value)
        if (tab !== undefined) setCategoryTab(tab)
      },
      canResetFilters: Boolean(search.searchValue) || categoryTab !== 'all',
      onResetFilters: () => { search.onSearchChange(''); setCategoryTab('all') },
    },
  }
}

/** A replacement retires its predecessor. Layout cleanup invalidates even transports that ignore cancellation. */
export function useAsyncOps<K extends string = 'default'>(scope?: unknown, revision?: unknown) {
  const ops = useMemo(() => {
    const active = new Map<K, AbortController>()
    const invalidate = () => {
      for (const controller of active.values()) controller.abort()
      active.clear()
    }
    const start = (kind: K) => {
      active.get(kind)?.abort()
      const controller = new AbortController()
      active.set(kind, controller)
      return controller.signal
    }
    return {
      mounted: false, start, invalidate,
      finish: (kind: K) => active.delete(kind),
      begin(kind: K) {
        const signal = start(kind)
        return () => !signal.aborted
      },
    }
  }, [scope, revision])
  useIsomorphicLayoutEffect(() => {
    ops.mounted = true
    return () => { ops.mounted = false; ops.invalidate() }
  }, [ops])
  return ops
}

/** The map blocks same-tick repeats. Publish immutable snapshots so pending actions survive selection changes. */
export function usePendingActions<K extends string>(scope?: string) {
  const [pending, publish] = useState<ReadonlyMap<string, K>>(() => new Map())
  const ops = useAsyncOps<string>(scope)
  const running = useMemo(() => new Map<string, K>(), [ops])
  useIsomorphicLayoutEffect(() => {
    publish((prev) => !prev.size && !running.size ? prev : new Map(running))
  }, [running])
  const run = async (id: string, action: K, task: (current: () => boolean) => Promise<unknown>) => {
    if (!ops.mounted || running.has(id)) return
    running.set(id, action)
    publish(new Map(running))
    try {
      await task(ops.begin(id))
    } finally {
      ops.finish(id)
      running.delete(id)
      if (ops.mounted) publish(new Map(running))
    }
  }
  return { pending, run, isBusy: () => running.size > 0 }
}

/** Independent buttons may run concurrently. A caller can chain the next step only after a current success. */
export function useDialogTasks<K extends string>(scope: string) {
  const { pending, run } = usePendingActions<K>(scope)
  const execute = async (kind: K, task: (current: () => boolean) => Promise<void>, onError: (message: string) => void) => {
    let succeeded = false
    await run(kind, kind, async (current) => {
      try {
        await task(current)
        succeeded = current()
      } catch (err) {
        if (current()) onError(errorText(err))
      }
    })
    return succeeded
  }
  return { pending, execute }
}

/** Layered Esc guard for ModalDialog `onEscapeKeyDown`: clears a focused filter input before dismissing. */
export function useEscClearInput(
  inputRef: RefObject<HTMLInputElement | null>,
  value: string,
  onClear: () => void,
): (event: KeyboardEvent) => void {
  return (event: KeyboardEvent) => {
    if (inputRef.current === null || document.activeElement !== inputRef.current) return
    if (isImeComposing(event)) { event.preventDefault(); return }
    if (value !== '') { event.preventDefault(); onClear() }
  }
}

export function notify(
  pushNotice: HelmxStoreActions['pushNotice'] | undefined,
  level: ToastNotice['level'],
  title: string,
  body?: string,
): void {
  pushNotice?.({ type: 'notification', level, title, ...(body !== undefined ? { body } : {}) })
}

export function notifyError(
  pushNotice: HelmxStoreActions['pushNotice'] | undefined,
  title: string,
  err: unknown,
): void {
  notify(pushNotice, 'error', title, errorText(err))
}
