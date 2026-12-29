/** Pure, zero-React / zero-DOM state machine for dynamic multi-tab strips (`@helmx/ui`). */
import type { HelmxIconName } from '../icons.js'
import type { StatusLightTone } from './status-light-model.js'

export interface TabStripItem {
  key: string
  label: string
  icon?: HelmxIconName
  fixed?: boolean
  preview?: boolean
  dirty?: boolean
  statusTone?: StatusLightTone
  statusLabel?: string
  subtitle?: string
  title?: string
}

export interface TabStripState { tabs: ReadonlyArray<TabStripItem>; activeKey: string; mru: ReadonlyArray<string> }
export interface OpenTabOptions {
  mode?: 'preview' | 'pinned'
  insertAfterActive?: boolean
  /** Replace this slot (rename), append a separate preview (null), or use the first preview (undefined). */
  replaceKey?: string | null
}
export interface CloseTabsOptions { skipDirty?: boolean }
export interface PruneTabsOptions { keepDirty?: boolean; fallbackActiveKey?: string }
export type TabStripItemMetaPatch = Partial<Pick<TabStripItem, 'label' | 'icon' | 'dirty' | 'statusTone' | 'statusLabel' | 'subtitle' | 'title'>>
export interface KeepAliveOptions { protectedKeys?: ReadonlySet<string>; cleanMruLimit: number }

const META_KEYS = ['icon', 'fixed', 'preview', 'dirty', 'statusTone', 'statusLabel', 'subtitle', 'title'] as const

function mergeTab(previous: TabStripItem, patch: TabStripItemMetaPatch, opening?: OpenTabOptions['mode']): TabStripItem {
  const next: TabStripItem = { key: previous.key, label: patch.label ?? previous.label }
  const fields: Partial<TabStripItem> = patch
  // Reopening inherits omitted metadata. An explicit undefined in a patch clears it.
  function copy<K extends typeof META_KEYS[number]>(key: K) {
    let value: TabStripItem[K] | undefined = previous[key]
    if (opening) value = fields[key] ?? value
    else if (key !== 'fixed' && key !== 'preview' && key in fields) value = fields[key]
    if (value !== undefined) next[key] = value
  }
  for (const key of META_KEYS) copy(key)
  if (opening) next.preview = !next.fixed && !next.dirty && opening === 'preview' && previous.preview === true
  else if (next.dirty === true) next.preview = false
  return next
}

export function firstNonFixedIndex(tabs: ReadonlyArray<TabStripItem>): number {
  return tabs.findLastIndex(tab => tab.fixed === true) + 1
}

function touchMru(mru: ReadonlyArray<string>, tabs: ReadonlyArray<TabStripItem>, promoteKey?: string): string[] {
  const remaining = new Set(tabs.filter(tab => !tab.fixed).map(tab => tab.key))
  const order = promoteKey === undefined ? mru : [promoteKey, ...mru]
  return order.filter(key => remaining.delete(key))
}

function reconcileActiveKey(prev: ReadonlyArray<TabStripItem>, next: ReadonlyArray<TabStripItem>, prevActive: string): string {
  if (next.length === 0) return ''
  if (next.some((t) => t.key === prevActive)) return prevActive
  const alive = new Set(next.map((t) => t.key))
  const idx = prev.findIndex((t) => t.key === prevActive)
  if (idx !== -1) {
    for (let i = idx + 1; i < prev.length; i++) if (alive.has(prev[i]!.key)) return prev[i]!.key
    for (let i = idx - 1; i >= 0; i--) if (alive.has(prev[i]!.key)) return prev[i]!.key
  }
  return next[0]!.key
}

function settleTabs(state: TabStripState, nextTabs: TabStripItem[], nextActiveKey: string): TabStripState {
  const promote = nextActiveKey !== state.activeKey && nextActiveKey !== '' ? nextActiveKey : undefined
  return { tabs: nextTabs, activeKey: nextActiveKey, mru: touchMru(state.mru, nextTabs, promote) }
}

function filterAndSettle(state: TabStripState, keep: (tab: TabStripItem, index: number) => boolean, fallbackActive?: string): TabStripState {
  const nextTabs = state.tabs.filter(keep)
  if (nextTabs.length === state.tabs.length) return state
  const nextActive = fallbackActive !== undefined
    ? (nextTabs.some((t) => t.key === state.activeKey) ? state.activeKey : fallbackActive)
    : reconcileActiveKey(state.tabs, nextTabs, state.activeKey)
  return settleTabs(state, nextTabs, nextActive)
}

const replaceAt = (tabs: ReadonlyArray<TabStripItem>, i: number, item: TabStripItem): TabStripItem[] => { const n = tabs.slice(); n[i] = item; return n }
const keepProtected = (t: TabStripItem, keepDirty: boolean): boolean => t.fixed === true || (keepDirty && t.dirty === true)

export function openTab(state: TabStripState, item: TabStripItem, options?: OpenTabOptions): TabStripState {
  const mode = item.fixed ? 'pinned' : (options?.mode ?? (item.preview ? 'preview' : 'pinned'))
  const tabs = state.tabs.slice()
  const existing = tabs.findIndex(tab => tab.key === item.key)
  const replace = options?.replaceKey
  const source = replace == null ? -1 : tabs.findIndex(tab => tab.key === replace)
  if (existing >= 0) {
    tabs[existing] = mergeTab(tabs[existing]!, item, mode)
    if (source >= 0 && source !== existing && !tabs[source]!.fixed) tabs.splice(source, 1)
  } else if (item.fixed) {
    tabs.splice(firstNonFixedIndex(tabs), 0, { ...item, fixed: true, preview: false })
  } else {
    const preview = mode === 'preview' && !item.dirty
    const slot = preview && replace === undefined ? tabs.findIndex(tab => !tab.fixed && tab.preview === true) : source
    const next = { ...item, preview }
    if (slot >= 0 && (source >= 0 || !tabs[slot]!.dirty)) tabs[slot] = next
    else {
      if (slot >= 0) tabs[slot] = { ...tabs[slot]!, preview: false }
      const active = options?.insertAfterActive === false ? -1 : tabs.findIndex(tab => tab.key === state.activeKey)
      tabs.splice(active < 0 ? tabs.length : Math.max(active + 1, firstNonFixedIndex(tabs)), 0, next)
    }
  }
  return { tabs, activeKey: item.key, mru: touchMru(state.mru, tabs, item.key) }
}

export function pinTab(state: TabStripState, key: string): TabStripState {
  const idx = state.tabs.findIndex((t) => t.key === key)
  return idx === -1 || !state.tabs[idx]!.preview
    ? state
    : { tabs: replaceAt(state.tabs, idx, { ...state.tabs[idx]!, preview: false }), activeKey: state.activeKey, mru: state.mru }
}

export function activateTab(state: TabStripState, key: string): TabStripState {
  const target = state.tabs.find((t) => t.key === key)
  if (!target) return state
  const nextMru = touchMru(state.mru, state.tabs, target.fixed ? undefined : key)
  if (state.activeKey === key && state.mru.length === nextMru.length && state.mru.every((k, i) => k === nextMru[i])) return state
  return { tabs: state.tabs, activeKey: key, mru: nextMru }
}

export function reorderTab(state: TabStripState, fromKey: string, toIndex: number): TabStripState {
  if (!Number.isFinite(toIndex)) return state
  const fromIdx = state.tabs.findIndex((t) => t.key === fromKey)
  if (fromIdx === -1 || state.tabs[fromIdx]!.fixed) return state
  const minIdx = firstNonFixedIndex(state.tabs)
  const maxIdx = state.tabs.length - 1
  if (minIdx >= maxIdx) return state
  const clampedTo = Math.max(minIdx, Math.min(maxIdx, Math.trunc(toIndex)))
  if (clampedTo === fromIdx) return state
  const nextTabs = state.tabs.slice()
  const [moved] = nextTabs.splice(fromIdx, 1)
  nextTabs.splice(clampedTo, 0, moved!)
  return { tabs: nextTabs, activeKey: state.activeKey, mru: state.mru }
}

export function closeTab(state: TabStripState, key: string): TabStripState {
  const idx = state.tabs.findIndex((t) => t.key === key)
  if (idx === -1 || state.tabs[idx]!.fixed) return state
  return filterAndSettle(state, (_, index) => index !== idx)
}

export function closeOtherTabs(state: TabStripState, keepKey: string, options?: CloseTabsOptions): TabStripState {
  if (!state.tabs.some((t) => t.key === keepKey)) return state
  return filterAndSettle(state, (t) => t.key === keepKey || keepProtected(t, options?.skipDirty ?? true), keepKey)
}

export function closeTabsToRight(state: TabStripState, pivotKey: string, options?: CloseTabsOptions): TabStripState {
  const pivotIdx = state.tabs.findIndex((t) => t.key === pivotKey)
  if (pivotIdx === -1) return state
  return filterAndSettle(state, (t, idx) => idx <= pivotIdx || keepProtected(t, options?.skipDirty ?? true), pivotKey)
}

export function closeAllClosableTabs(state: TabStripState, options?: CloseTabsOptions): TabStripState {
  return filterAndSettle(state, (t) => keepProtected(t, options?.skipDirty ?? true))
}

export function pruneTabs(state: TabStripState, validKeys: ReadonlySet<string>, options?: PruneTabsOptions): TabStripState {
  const fallback = options?.fallbackActiveKey
  return filterAndSettle(state, (t) => validKeys.has(t.key) || keepProtected(t, options?.keepDirty ?? true),
    fallback && validKeys.has(fallback) && state.tabs.some(tab => tab.key === fallback) ? fallback : undefined)
}

export function updateTabMeta(state: TabStripState, key: string, patch: TabStripItemMetaPatch): TabStripState {
  const idx = state.tabs.findIndex((t) => t.key === key)
  if (idx === -1) return state
  const cur = state.tabs[idx]!
  const updated = mergeTab(cur, patch)
  if (updated.label === cur.label && META_KEYS.every(key => updated[key] === cur[key])) return state
  return { tabs: replaceAt(state.tabs, idx, updated), activeKey: state.activeKey, mru: state.mru }
}

export function computeKeptAliveKeys(state: TabStripState, options: KeepAliveOptions): ReadonlySet<string> {
  const openKeys = new Set<string>()
  const kept = new Set<string>()
  for (const tab of state.tabs) {
    openKeys.add(tab.key)
    if (tab.fixed || tab.dirty) kept.add(tab.key)
  }
  if (state.activeKey !== '' && openKeys.has(state.activeKey)) kept.add(state.activeKey)
  for (const key of options.protectedKeys ?? []) if (openKeys.has(key)) kept.add(key)
  const cleanLimit = Number.isFinite(options.cleanMruLimit) ? Math.max(0, Math.floor(options.cleanMruLimit)) : 0
  let added = 0
  for (const key of state.mru) {
    if (added >= cleanLimit) break
    if (!openKeys.has(key) || kept.has(key)) continue
    kept.add(key)
    added += 1
  }
  return kept
}
