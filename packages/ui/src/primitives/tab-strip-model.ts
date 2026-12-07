/**
 * Pure, zero-React / zero-DOM state machine for dynamic multi-tab strips (`@helmx/ui`).
 *
 * Shared by both the host workspace (multi-conversation / multi-view working set)
 * and plugin screens (e.g. Notes Library multi-note tabs):
 * - fixed tabs remain pinned at the start and cannot be closed or superseded;
 * - VS Code-style preview slots (`preview: true`) are replaced in-place on single-click
 *   open, automatically promoted to pinned if dirty or edited via `updateTabMeta`, and
 *   never demote an already-pinned tab back to preview;
 * - MRU ordering over non-fixed tabs powers bounded keep-alive eviction
 *   (`computeKeptAliveKeys`) while protecting fixed, active, dirty, and explicitly
 *   protected tabs.
 */
import type { HelmxIconName } from '../icons.js'
import type { StatusLightTone } from './status-light-model.js'

export interface TabStripItem {
  key: string
  label: string
  icon?: HelmxIconName
  /** Fixed/system tab (e.g. "Recent") that cannot be closed and stays pinned at start. */
  fixed?: boolean
  /** True = VS Code-style italic preview slot replaced on next single-click open. */
  preview?: boolean
  /** Unsaved edits indicator (`●`). */
  dirty?: boolean
  /** Live status light tone (shared with `@helmx/ui` `<StatusLight>`). */
  statusTone?: StatusLightTone
  /** Optional localized hover tooltip for the live status light. */
  statusLabel?: string
  /** Optional secondary description line shown in tab switchers (e.g. vault/path or agent/model). */
  subtitle?: string
  title?: string
}

export interface TabStripState {
  tabs: ReadonlyArray<TabStripItem>
  activeKey: string
  /** MRU order of non-fixed tab keys for bounded keep-alive eviction. */
  mru: ReadonlyArray<string>
}

export interface OpenTabOptions {
  /** `'preview'` opens into/replaces the italic preview slot; `'pinned'` (default) keeps the tab open. */
  mode?: 'preview' | 'pinned'
  /** Insert new tabs right after the active tab (default `true`); `false` appends to the end. Never inserts before `fixed` tabs. */
  insertAfterActive?: boolean
}

export interface CloseTabsOptions {
  /** Keep tabs with `dirty: true` so unsaved edits are never silently discarded (default `true`). */
  skipDirty?: boolean
}

export interface PruneTabsOptions {
  /** Keep tabs with `dirty: true` even when missing from `validKeys` (default `true`). */
  keepDirty?: boolean
}

export type TabStripItemMetaPatch = Partial<
  Pick<TabStripItem, 'label' | 'icon' | 'dirty' | 'statusTone' | 'statusLabel' | 'subtitle' | 'title'>
>

export interface KeepAliveOptions {
  /** Extra open tab keys that must stay mounted regardless of `cleanMruLimit` (e.g. streaming conversations). */
  protectedKeys?: ReadonlySet<string>
  /** Maximum number of remaining clean non-fixed, non-active, non-protected tabs kept alive from `mru`. */
  cleanMruLimit: number
}

function firstNonFixedIndex(tabs: ReadonlyArray<TabStripItem>): number {
  let lastFixed = -1
  for (let i = 0; i < tabs.length; i++) {
    if (tabs[i]!.fixed === true) {
      lastFixed = i
    }
  }
  return lastFixed + 1
}

function resolveInsertIndex(
  tabs: ReadonlyArray<TabStripItem>,
  activeKey: string,
  insertAfterActive: boolean,
): number {
  const minIndex = firstNonFixedIndex(tabs)
  if (!insertAfterActive) {
    return tabs.length
  }
  const activeIdx = tabs.findIndex((t) => t.key === activeKey)
  if (activeIdx === -1) {
    return tabs.length
  }
  return Math.max(activeIdx + 1, minIndex)
}

function touchMru(
  mru: ReadonlyArray<string>,
  tabs: ReadonlyArray<TabStripItem>,
  promoteKey?: string,
): string[] {
  const nonFixedKeys = new Set<string>()
  for (const tab of tabs) {
    if (tab.fixed !== true) {
      nonFixedKeys.add(tab.key)
    }
  }
  const next: string[] = []
  const seen = new Set<string>()
  if (promoteKey !== undefined && nonFixedKeys.has(promoteKey)) {
    next.push(promoteKey)
    seen.add(promoteKey)
  }
  for (const key of mru) {
    if (nonFixedKeys.has(key) && !seen.has(key)) {
      next.push(key)
      seen.add(key)
    }
  }
  return next
}

function arraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function reconcileActiveKey(
  prevTabs: ReadonlyArray<TabStripItem>,
  nextTabs: ReadonlyArray<TabStripItem>,
  prevActiveKey: string,
): string {
  if (nextTabs.length === 0) return ''
  if (nextTabs.some((t) => t.key === prevActiveKey)) return prevActiveKey

  const surviving = new Set(nextTabs.map((t) => t.key))
  const prevIdx = prevTabs.findIndex((t) => t.key === prevActiveKey)
  if (prevIdx !== -1) {
    // Prefer right neighbor, then left neighbor.
    for (let i = prevIdx + 1; i < prevTabs.length; i++) {
      const candidate = prevTabs[i]!.key
      if (surviving.has(candidate)) return candidate
    }
    for (let i = prevIdx - 1; i >= 0; i--) {
      const candidate = prevTabs[i]!.key
      if (surviving.has(candidate)) return candidate
    }
  }
  return nextTabs[0]!.key
}

/**
 * Settle the strip after `state.tabs` shrank to `nextTabs`: a newly activated neighbor
 * (active key changed to a non-empty key) is promoted to the MRU front.
 */
function settleTabs(state: TabStripState, nextTabs: TabStripItem[], nextActiveKey: string): TabStripState {
  const promoteKey =
    nextActiveKey !== state.activeKey && nextActiveKey !== '' ? nextActiveKey : undefined
  return {
    tabs: nextTabs,
    activeKey: nextActiveKey,
    mru: touchMru(state.mru, nextTabs, promoteKey),
  }
}

/**
 * Open or focus a tab in the strip:
 * - Existing key: activates it, refreshes metadata, and promotes `preview` -> `false` when `mode === 'pinned'` or `dirty === true`.
 * - New key in `'preview'` mode: replaces an existing clean `preview` tab in-place; if the existing preview tab is `dirty`, promotes it to pinned and opens a new preview tab.
 * - New key in `'pinned'` mode (or `fixed: true`): inserts after the active tab (never before `fixed` tabs).
 */
export function openTab(
  state: TabStripState,
  item: TabStripItem,
  options?: OpenTabOptions,
): TabStripState {
  const mode: 'preview' | 'pinned' =
    item.fixed === true
      ? 'pinned'
      : (options?.mode ?? (item.preview === true ? 'preview' : 'pinned'))
  const insertAfterActive = options?.insertAfterActive ?? true

  const existingIdx = state.tabs.findIndex((t) => t.key === item.key)
  if (existingIdx !== -1) {
    const existing = state.tabs[existingIdx]!
    const nextFixed = item.fixed !== undefined ? item.fixed : existing.fixed
    const nextDirty = item.dirty !== undefined ? item.dirty : existing.dirty
    const nextPreview =
      nextFixed === true || nextDirty === true || mode === 'pinned'
        ? false
        : existing.preview === true

    const updated: TabStripItem = {
      ...existing,
      label: item.label,
      ...(item.icon !== undefined ? { icon: item.icon } : {}),
      ...(nextFixed !== undefined ? { fixed: nextFixed } : {}),
      preview: nextPreview,
      ...(nextDirty !== undefined ? { dirty: nextDirty } : {}),
      ...(item.statusTone !== undefined ? { statusTone: item.statusTone } : {}),
      ...(item.statusLabel !== undefined ? { statusLabel: item.statusLabel } : {}),
      ...(item.subtitle !== undefined ? { subtitle: item.subtitle } : {}),
      ...(item.title !== undefined ? { title: item.title } : {}),
    }

    const nextTabs = state.tabs.slice()
    nextTabs[existingIdx] = updated
    return {
      tabs: nextTabs,
      activeKey: updated.key,
      mru: touchMru(state.mru, nextTabs, updated.fixed === true ? undefined : updated.key),
    }
  }

  if (item.fixed === true) {
    const newFixed: TabStripItem = { ...item, fixed: true, preview: false }
    const insertIdx = firstNonFixedIndex(state.tabs)
    const nextTabs = [
      ...state.tabs.slice(0, insertIdx),
      newFixed,
      ...state.tabs.slice(insertIdx),
    ]
    return {
      tabs: nextTabs,
      activeKey: newFixed.key,
      mru: touchMru(state.mru, nextTabs),
    }
  }

  const isPreview = mode === 'preview' && item.dirty !== true
  const newTab: TabStripItem = { ...item, preview: isPreview }

  if (isPreview) {
    const previewIdx = state.tabs.findIndex((t) => t.fixed !== true && t.preview === true)
    if (previewIdx !== -1) {
      const existingPreview = state.tabs[previewIdx]!
      if (existingPreview.dirty === true) {
        const promotedTabs = state.tabs.slice()
        promotedTabs[previewIdx] = { ...existingPreview, preview: false }
        const insertIdx = resolveInsertIndex(promotedTabs, state.activeKey, insertAfterActive)
        const nextTabs = [
          ...promotedTabs.slice(0, insertIdx),
          newTab,
          ...promotedTabs.slice(insertIdx),
        ]
        return {
          tabs: nextTabs,
          activeKey: newTab.key,
          mru: touchMru(state.mru, nextTabs, newTab.key),
        }
      }

      const nextTabs = state.tabs.slice()
      nextTabs[previewIdx] = newTab
      return {
        tabs: nextTabs,
        activeKey: newTab.key,
        mru: touchMru(state.mru, nextTabs, newTab.key),
      }
    }
  }

  const insertIdx = resolveInsertIndex(state.tabs, state.activeKey, insertAfterActive)
  const nextTabs = [
    ...state.tabs.slice(0, insertIdx),
    newTab,
    ...state.tabs.slice(insertIdx),
  ]
  return {
    tabs: nextTabs,
    activeKey: newTab.key,
    mru: touchMru(state.mru, nextTabs, newTab.key),
  }
}

/** Promote a preview tab to a pinned tab (`preview: false`). */
export function pinTab(state: TabStripState, key: string): TabStripState {
  const idx = state.tabs.findIndex((t) => t.key === key)
  if (idx === -1) return state
  const current = state.tabs[idx]!
  if (current.preview !== true) return state
  const nextTabs = state.tabs.slice()
  nextTabs[idx] = { ...current, preview: false }
  return {
    tabs: nextTabs,
    activeKey: state.activeKey,
    mru: state.mru,
  }
}

/** Activate an existing tab and refresh MRU ordering. */
export function activateTab(state: TabStripState, key: string): TabStripState {
  const target = state.tabs.find((t) => t.key === key)
  if (target === undefined) return state
  const nextMru = touchMru(state.mru, state.tabs, target.fixed === true ? undefined : key)
  if (state.activeKey === key && arraysEqual(state.mru, nextMru)) {
    return state
  }
  return {
    tabs: state.tabs,
    activeKey: key,
    mru: nextMru,
  }
}

/**
 * Move a non-fixed tab to `toIndex` without changing `activeKey`, `mru`, or `preview`:
 * - `fixed: true` tabs cannot be moved, and non-fixed tabs cannot be placed before `fixed` tabs;
 * - non-finite indices or no-op moves return the original `state` reference.
 */
export function reorderTab(
  state: TabStripState,
  fromKey: string,
  toIndex: number,
): TabStripState {
  if (!Number.isFinite(toIndex)) return state
  const fromIdx = state.tabs.findIndex((t) => t.key === fromKey)
  if (fromIdx === -1) return state
  if (state.tabs[fromIdx]!.fixed === true) return state
  const minIdx = firstNonFixedIndex(state.tabs)
  const maxIdx = state.tabs.length - 1
  if (minIdx >= maxIdx) return state
  const clampedTo = Math.max(minIdx, Math.min(maxIdx, Math.trunc(toIndex)))
  if (clampedTo === fromIdx) return state
  const nextTabs = state.tabs.slice()
  const [moved] = nextTabs.splice(fromIdx, 1)
  nextTabs.splice(clampedTo, 0, moved!)
  return {
    tabs: nextTabs,
    activeKey: state.activeKey,
    mru: state.mru,
  }
}

/** Close a single non-fixed tab and reconcile `activeKey` (right neighbor -> left neighbor -> first remaining). */
export function closeTab(state: TabStripState, key: string): TabStripState {
  const idx = state.tabs.findIndex((t) => t.key === key)
  if (idx === -1) return state
  if (state.tabs[idx]!.fixed === true) return state

  const nextTabs = [...state.tabs.slice(0, idx), ...state.tabs.slice(idx + 1)]
  return settleTabs(state, nextTabs, reconcileActiveKey(state.tabs, nextTabs, state.activeKey))
}

/** Close all non-fixed tabs except `keepKey` (skips `dirty` tabs by default). */
export function closeOtherTabs(
  state: TabStripState,
  keepKey: string,
  options?: CloseTabsOptions,
): TabStripState {
  if (!state.tabs.some((t) => t.key === keepKey)) return state
  const skipDirty = options?.skipDirty ?? true
  const nextTabs = state.tabs.filter(
    (t) => t.fixed === true || t.key === keepKey || (skipDirty && t.dirty === true),
  )
  if (nextTabs.length === state.tabs.length) return state

  const nextActiveKey = nextTabs.some((t) => t.key === state.activeKey)
    ? state.activeKey
    : keepKey
  return settleTabs(state, nextTabs, nextActiveKey)
}

/** Close all non-fixed tabs strictly to the right of `pivotKey` (skips `dirty` tabs by default). */
export function closeTabsToRight(
  state: TabStripState,
  pivotKey: string,
  options?: CloseTabsOptions,
): TabStripState {
  const pivotIdx = state.tabs.findIndex((t) => t.key === pivotKey)
  if (pivotIdx === -1) return state
  const skipDirty = options?.skipDirty ?? true

  const nextTabs = state.tabs.filter(
    (t, index) => index <= pivotIdx || t.fixed === true || (skipDirty && t.dirty === true),
  )
  if (nextTabs.length === state.tabs.length) return state

  const nextActiveKey = nextTabs.some((t) => t.key === state.activeKey)
    ? state.activeKey
    : pivotKey
  return settleTabs(state, nextTabs, nextActiveKey)
}

/** Close all non-fixed tabs (skips `dirty` tabs by default). */
export function closeAllClosableTabs(
  state: TabStripState,
  options?: CloseTabsOptions,
): TabStripState {
  const skipDirty = options?.skipDirty ?? true
  const nextTabs = state.tabs.filter(
    (t) => t.fixed === true || (skipDirty && t.dirty === true),
  )
  if (nextTabs.length === state.tabs.length) return state

  return settleTabs(state, nextTabs, reconcileActiveKey(state.tabs, nextTabs, state.activeKey))
}

/**
 * Remove tabs whose keys are no longer in `validKeys`, preserving `fixed` tabs
 * and (by default) `dirty` tabs, and reconciling `activeKey` if removed.
 */
export function pruneTabs(
  state: TabStripState,
  validKeys: ReadonlySet<string>,
  options?: PruneTabsOptions,
): TabStripState {
  const keepDirty = options?.keepDirty ?? true
  const nextTabs = state.tabs.filter(
    (t) => t.fixed === true || validKeys.has(t.key) || (keepDirty && t.dirty === true),
  )
  if (nextTabs.length === state.tabs.length) return state

  return settleTabs(state, nextTabs, reconcileActiveKey(state.tabs, nextTabs, state.activeKey))
}

/**
 * Patch a tab's display/status metadata.
 * Setting `patch.dirty === true` automatically promotes `preview` -> `false`.
 */
export function updateTabMeta(
  state: TabStripState,
  key: string,
  patch: TabStripItemMetaPatch,
): TabStripState {
  const idx = state.tabs.findIndex((t) => t.key === key)
  if (idx === -1) return state

  const current = state.tabs[idx]!
  const nextLabel = 'label' in patch && patch.label !== undefined ? patch.label : current.label
  const nextIcon = 'icon' in patch ? patch.icon : current.icon
  const nextDirty = 'dirty' in patch ? patch.dirty : current.dirty
  const nextStatusTone = 'statusTone' in patch ? patch.statusTone : current.statusTone
  const nextStatusLabel = 'statusLabel' in patch ? patch.statusLabel : current.statusLabel
  const nextSubtitle = 'subtitle' in patch ? patch.subtitle : current.subtitle
  const nextTitle = 'title' in patch ? patch.title : current.title
  const nextPreview = nextDirty === true ? false : current.preview

  if (
    nextLabel === current.label &&
    nextIcon === current.icon &&
    nextDirty === current.dirty &&
    nextStatusTone === current.statusTone &&
    nextStatusLabel === current.statusLabel &&
    nextSubtitle === current.subtitle &&
    nextTitle === current.title &&
    nextPreview === current.preview
  ) {
    return state
  }

  const nextTab: TabStripItem = {
    key: current.key,
    label: nextLabel,
    ...(nextIcon !== undefined ? { icon: nextIcon } : {}),
    ...(current.fixed !== undefined ? { fixed: current.fixed } : {}),
    ...(nextPreview !== undefined ? { preview: nextPreview } : {}),
    ...(nextDirty !== undefined ? { dirty: nextDirty } : {}),
    ...(nextStatusTone !== undefined ? { statusTone: nextStatusTone } : {}),
    ...(nextStatusLabel !== undefined ? { statusLabel: nextStatusLabel } : {}),
    ...(nextSubtitle !== undefined ? { subtitle: nextSubtitle } : {}),
    ...(nextTitle !== undefined ? { title: nextTitle } : {}),
  }

  const nextTabs = state.tabs.slice()
  nextTabs[idx] = nextTab
  return {
    tabs: nextTabs,
    activeKey: state.activeKey,
    mru: state.mru,
  }
}

/**
 * Compute the bounded set of open tab keys that should stay mounted/kept alive:
 * always keeps `fixed` tabs + `activeKey` + any `dirty` tab + open `protectedKeys`
 * + the top `cleanMruLimit` remaining clean tabs from `mru`.
 */
export function computeKeptAliveKeys(
  state: TabStripState,
  options: KeepAliveOptions,
): ReadonlySet<string> {
  const openKeys = new Set<string>()
  const kept = new Set<string>()

  for (const tab of state.tabs) {
    openKeys.add(tab.key)
    if (tab.fixed === true || tab.dirty === true) {
      kept.add(tab.key)
    }
  }

  if (state.activeKey !== '' && openKeys.has(state.activeKey)) {
    kept.add(state.activeKey)
  }

  if (options.protectedKeys !== undefined) {
    for (const key of options.protectedKeys) {
      if (openKeys.has(key)) {
        kept.add(key)
      }
    }
  }

  const cleanLimit = Number.isFinite(options.cleanMruLimit)
    ? Math.max(0, Math.floor(options.cleanMruLimit))
    : 0

  let addedClean = 0
  if (cleanLimit > 0) {
    for (const key of state.mru) {
      if (addedClean >= cleanLimit) break
      if (!openKeys.has(key) || kept.has(key)) continue
      kept.add(key)
      addedClean += 1
    }
  }

  return kept
}
