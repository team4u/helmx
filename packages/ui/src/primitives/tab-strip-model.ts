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
export interface OpenTabOptions { mode?: 'preview' | 'pinned'; insertAfterActive?: boolean }
export interface CloseTabsOptions { skipDirty?: boolean }
export interface PruneTabsOptions { keepDirty?: boolean }
export type TabStripItemMetaPatch = Partial<Pick<TabStripItem, 'label' | 'icon' | 'dirty' | 'statusTone' | 'statusLabel' | 'subtitle' | 'title'>>
export interface KeepAliveOptions { protectedKeys?: ReadonlySet<string>; cleanMruLimit: number }

const META_KEYS = ['icon', 'fixed', 'preview', 'dirty', 'statusTone', 'statusLabel', 'subtitle', 'title'] as const

function buildTabItem(key: string, label: string, fields: Partial<Omit<TabStripItem, 'key' | 'label'>>): TabStripItem {
  const out: TabStripItem = { key, label }
  for (const k of META_KEYS) if (fields[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = fields[k]
  return out
}

export function firstNonFixedIndex(tabs: ReadonlyArray<TabStripItem>): number {
  let lastFixed = -1
  for (let i = 0; i < tabs.length; i++) if (tabs[i]!.fixed === true) lastFixed = i
  return lastFixed + 1
}

function touchMru(mru: ReadonlyArray<string>, tabs: ReadonlyArray<TabStripItem>, promoteKey?: string): string[] {
  const nonFixed = new Set(tabs.filter((t) => !t.fixed).map((t) => t.key))
  const seen = new Set<string>()
  const next: string[] = []
  for (const key of [promoteKey, ...mru]) {
    if (key !== undefined && nonFixed.has(key) && !seen.has(key)) { seen.add(key); next.push(key) }
  }
  return next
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

const insertAt = (tabs: ReadonlyArray<TabStripItem>, i: number, item: TabStripItem): TabStripItem[] => [...tabs.slice(0, i), item, ...tabs.slice(i)]
const replaceAt = (tabs: ReadonlyArray<TabStripItem>, i: number, item: TabStripItem): TabStripItem[] => { const n = tabs.slice(); n[i] = item; return n }
const keepProtected = (t: TabStripItem, keepDirty: boolean): boolean => t.fixed === true || (keepDirty && t.dirty === true)

export function openTab(state: TabStripState, item: TabStripItem, options?: OpenTabOptions): TabStripState {
  const mode = item.fixed ? 'pinned' : (options?.mode ?? (item.preview ? 'preview' : 'pinned'))
  const existingIdx = state.tabs.findIndex((t) => t.key === item.key)

  if (existingIdx !== -1) {
    const prev = state.tabs[existingIdx]!
    const fixed = item.fixed ?? prev.fixed
    const dirty = item.dirty ?? prev.dirty
    const updated = buildTabItem(prev.key, item.label, {
      icon: item.icon ?? prev.icon, fixed, dirty,
      preview: fixed || dirty || mode === 'pinned' ? false : prev.preview === true,
      statusTone: item.statusTone ?? prev.statusTone, statusLabel: item.statusLabel ?? prev.statusLabel,
      subtitle: item.subtitle ?? prev.subtitle, title: item.title ?? prev.title,
    })
    const nextTabs = replaceAt(state.tabs, existingIdx, updated)
    return { tabs: nextTabs, activeKey: updated.key, mru: touchMru(state.mru, nextTabs, updated.fixed ? undefined : updated.key) }
  }

  if (item.fixed) {
    const nextTabs = insertAt(state.tabs, firstNonFixedIndex(state.tabs), { ...item, fixed: true, preview: false })
    return { tabs: nextTabs, activeKey: item.key, mru: touchMru(state.mru, nextTabs) }
  }

  const isPreview = mode === 'preview' && !item.dirty
  const newTab: TabStripItem = { ...item, preview: isPreview }
  let baseTabs: ReadonlyArray<TabStripItem> = state.tabs

  if (isPreview) {
    const previewIdx = state.tabs.findIndex((t) => !t.fixed && t.preview === true)
    if (previewIdx !== -1) {
      const prevPreview = state.tabs[previewIdx]!
      if (!prevPreview.dirty) {
        const nextTabs = replaceAt(state.tabs, previewIdx, newTab)
        return { tabs: nextTabs, activeKey: newTab.key, mru: touchMru(state.mru, nextTabs, newTab.key) }
      }
      baseTabs = replaceAt(state.tabs, previewIdx, { ...prevPreview, preview: false })
    }
  }

  const activeIdx = (options?.insertAfterActive ?? true) ? baseTabs.findIndex((t) => t.key === state.activeKey) : -1
  const insertIdx = activeIdx === -1 ? baseTabs.length : Math.max(activeIdx + 1, firstNonFixedIndex(baseTabs))
  const nextTabs = insertAt(baseTabs, insertIdx, newTab)
  return { tabs: nextTabs, activeKey: newTab.key, mru: touchMru(state.mru, nextTabs, newTab.key) }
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
  const nextTabs = [...state.tabs.slice(0, idx), ...state.tabs.slice(idx + 1)]
  return settleTabs(state, nextTabs, reconcileActiveKey(state.tabs, nextTabs, state.activeKey))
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
  return filterAndSettle(state, (t) => validKeys.has(t.key) || keepProtected(t, options?.keepDirty ?? true))
}

export function updateTabMeta(state: TabStripState, key: string, patch: TabStripItemMetaPatch): TabStripState {
  const idx = state.tabs.findIndex((t) => t.key === key)
  if (idx === -1) return state
  const cur = state.tabs[idx]!
  const nextLabel = 'label' in patch && patch.label !== undefined ? patch.label : cur.label
  const nextDirty = 'dirty' in patch ? patch.dirty : cur.dirty
  const nextFields = {
    icon: 'icon' in patch ? patch.icon : cur.icon,
    fixed: cur.fixed,
    dirty: nextDirty,
    statusTone: 'statusTone' in patch ? patch.statusTone : cur.statusTone,
    statusLabel: 'statusLabel' in patch ? patch.statusLabel : cur.statusLabel,
    subtitle: 'subtitle' in patch ? patch.subtitle : cur.subtitle,
    title: 'title' in patch ? patch.title : cur.title,
    preview: nextDirty === true ? false : cur.preview,
  }
  if (nextLabel === cur.label && META_KEYS.every((k) => nextFields[k] === cur[k])) return state
  return { tabs: replaceAt(state.tabs, idx, buildTabItem(cur.key, nextLabel, nextFields)), activeKey: state.activeKey, mru: state.mru }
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
