/**
 * Pure single-source-of-truth helpers for user-customizable Activity Rail sidebar views
 * (pinning overrides, explicit ordering, screen-key deduplication, and local cold-start cache).
 * Zero React dependencies.
 */
import {
  cloneUiPreferences,
  createDefaultUiPreferences,
  parseUiPreferencesOrNull,
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type ScreenSpec,
  type SidebarItemBadgeSpec,
  type SidebarItemSpec,
  type SidebarViewsPreference,
  type UiPreferences,
} from '@helmx/protocol/browser'
import type { UiStateAddress, UiStateStore } from '@helmx/ui'
import { isPluginSummaryActive, type PluginActivityLike } from '../lib/live-state.js'
import { resolveTargetString, type QualifiedUiSpec, type ResolvedTarget } from '../lib/types.js'

export interface CanonicalSidebarScreenEntry {
  key: string
  screenKey: string
  pluginId: string
  label: string
  icon: string
  order: number
  target: Extract<ResolvedTarget, { kind: 'screen' }>
  badge?: SidebarItemBadgeSpec
  defaultPinned: boolean
}

export interface PartitionedSidebarViews {
  pinned: CanonicalSidebarScreenEntry[]
  unpinned: CanonicalSidebarScreenEntry[]
}

const UI_PREFERENCES_CACHE_ADDRESS: UiStateAddress = {
  owner: 'host',
  key: 'ui-preferences-cache',
}

/** Build the canonical `${pluginId}/${screenId}` screen preference key. */
export function screenKeyOf(pluginId: string, screenId: string): string {
  return `${pluginId}/${screenId}`
}

/** Whether a screen-backed sidebar item is effectively pinned to the top-level Activity Rail. */
export function isEffectiveQuickEntry(
  item: QualifiedUiSpec<SidebarItemSpec>,
  screenKey: string,
  sidebarViews?: SidebarViewsPreference,
): boolean {
  if (sidebarViews !== undefined && Object.hasOwn(sidebarViews.pinnedOverrides, screenKey)) {
    return sidebarViews.pinnedOverrides[screenKey] === true
  }
  return item.spec.quickEntry === true
}

function compareDefaultEntries(a: CanonicalSidebarScreenEntry, b: CanonicalSidebarScreenEntry): number {
  return a.order - b.order || a.key.localeCompare(b.key)
}

function hasExplicitScreenParams(target: Extract<ResolvedTarget, { kind: 'screen' }>): boolean {
  return target.params !== undefined && Object.keys(target.params).length > 0
}

/**
 * Collect canonical screen-backed sidebar entries, deduplicating multiple `sidebar.item`
 * contributions that target the same `${pluginId}/${screenId}` screen so Activity Rail icons,
 * Views routing, and workspace tab policies stay strictly 1:1 per screen.
 *
 * When a plugin registers both a base (param-free) and parameterized entry for one screen,
 * the param-free entry wins; ties break by `order` then `key`.
 */
export function buildCanonicalScreenSidebarEntries(input: {
  sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  conversations: ReadonlyArray<ConversationSummary>
  locale: HelmxLocale
  plugins?: ReadonlyArray<{ id: string } & PluginActivityLike>
}): CanonicalSidebarScreenEntry[] {
  const { sidebarItems, screens, conversations, locale, plugins } = input
  const isPluginActive = (pluginId: string): boolean => {
    if (plugins === undefined) return true
    const plugin = plugins.find((p) => p.id === pluginId)
    return plugin === undefined || isPluginSummaryActive(plugin)
  }

  const validScreenKeys = new Set<string>()
  for (const screen of screens) {
    if (!isPluginActive(screen.pluginId)) continue
    validScreenKeys.add(screenKeyOf(screen.pluginId, screen.spec.id))
  }

  const byScreenKey = new Map<string, CanonicalSidebarScreenEntry>()
  for (const item of sidebarItems) {
    if (!item.spec.target || !isPluginActive(item.pluginId)) continue
    const resolved = resolveTargetString(item.spec.target, conversations)
    if (resolved?.kind !== 'screen') continue
    const sKey = screenKeyOf(resolved.pluginId, resolved.screenId)
    if (!validScreenKeys.has(sKey)) continue
    const candidate: CanonicalSidebarScreenEntry = {
      key: `${item.pluginId}/${item.spec.id}`,
      screenKey: sKey,
      pluginId: item.pluginId,
      label: resolveLocalizedText(item.spec.label, locale),
      icon: item.spec.icon ?? 'panel-right',
      order: item.spec.order ?? 100,
      target: resolved,
      ...(item.spec.badge !== undefined ? { badge: item.spec.badge } : {}),
      defaultPinned: item.spec.quickEntry === true,
    }
    const existing = byScreenKey.get(sKey)
    if (existing === undefined) {
      byScreenKey.set(sKey, candidate)
      continue
    }
    const existingParameterized = hasExplicitScreenParams(existing.target)
    const candidateParameterized = hasExplicitScreenParams(candidate.target)
    const candidateWins =
      (existingParameterized && !candidateParameterized) ||
      (existingParameterized === candidateParameterized && compareDefaultEntries(candidate, existing) < 0)
    if (candidateWins) {
      byScreenKey.set(sKey, {
        ...candidate,
        defaultPinned: existing.defaultPinned || candidate.defaultPinned,
      })
    } else if (candidate.defaultPinned && !existing.defaultPinned) {
      byScreenKey.set(sKey, { ...existing, defaultPinned: true })
    }
  }

  return Array.from(byScreenKey.values()).sort(compareDefaultEntries)
}

/** Sort pinned entries according to user `pinnedOrder` (listed keys first, then default `order`/`key`). */
export function sortPinnedEntries<T extends { screenKey: string; order: number; key: string }>(
  entries: ReadonlyArray<T>,
  pinnedOrder?: readonly string[],
): T[] {
  const rank = new Map<string, number>()
  if (pinnedOrder !== undefined) {
    for (let i = 0; i < pinnedOrder.length; i += 1) {
      const k = pinnedOrder[i]
      if (k !== undefined && !rank.has(k)) rank.set(k, i)
    }
  }
  return [...entries].sort((a, b) => {
    const ra = rank.get(a.screenKey)
    const rb = rank.get(b.screenKey)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.order - b.order || a.key.localeCompare(b.key)
  })
}

/** Partition canonical screen entries into ordered Activity Rail entries and unpinned Views entries. */
export function partitionSidebarViewEntries(
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>,
  sidebarViews?: SidebarViewsPreference,
): PartitionedSidebarViews {
  const pinnedRaw: CanonicalSidebarScreenEntry[] = []
  const unpinned: CanonicalSidebarScreenEntry[] = []
  const overrides = sidebarViews?.pinnedOverrides
  for (const entry of entries) {
    const isPinned =
      overrides !== undefined && Object.hasOwn(overrides, entry.screenKey)
        ? overrides[entry.screenKey] === true
        : entry.defaultPinned
    if (isPinned) pinnedRaw.push(entry)
    else unpinned.push(entry)
  }
  return {
    pinned: sortPinnedEntries(pinnedRaw, sidebarViews?.pinnedOrder),
    unpinned: unpinned.sort(compareDefaultEntries),
  }
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Collapse `pinnedOrder` back to `[]` when it already matches the natural default ordering of currently pinned entries. */
function simplifyPinnedOrder(
  nextOrder: readonly string[],
  nextPinnedEntries: ReadonlyArray<CanonicalSidebarScreenEntry>,
): string[] {
  const naturalOrder = [...nextPinnedEntries].sort(compareDefaultEntries).map((e) => e.screenKey)
  const visibleOrder = sortPinnedEntries(nextPinnedEntries, nextOrder).map((e) => e.screenKey)
  if (sameStringArray(visibleOrder, naturalOrder)) {
    const knownKeys = new Set(nextPinnedEntries.map((e) => e.screenKey))
    const preservedForeign = nextOrder.filter((k) => !knownKeys.has(k))
    return preservedForeign
  }
  return [...nextOrder]
}

/** Toggle a screen's Activity Rail pin state, keeping overrides minimal and appending newly pinned entries at the end. */
export function toggleSidebarViewPinned(
  current: SidebarViewsPreference,
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>,
  screenKey: string,
  nextPinned: boolean,
): SidebarViewsPreference {
  const target = entries.find((e) => e.screenKey === screenKey)
  if (target === undefined) return current
  const before = partitionSidebarViewEntries(entries, current)
  const pinnedOverrides: Record<string, boolean> = { ...current.pinnedOverrides }
  if (nextPinned === target.defaultPinned) {
    delete pinnedOverrides[screenKey]
  } else {
    pinnedOverrides[screenKey] = nextPinned
  }

  const visiblePinnedKeys = before.pinned.map((e) => e.screenKey)
  const visibleKeySet = new Set(entries.map((e) => e.screenKey))
  const foreignOrder = current.pinnedOrder.filter((k) => !visibleKeySet.has(k))

  let nextVisibleOrder: string[]
  if (nextPinned) {
    nextVisibleOrder = visiblePinnedKeys.includes(screenKey)
      ? visiblePinnedKeys
      : [...visiblePinnedKeys, screenKey]
  } else {
    nextVisibleOrder = visiblePinnedKeys.filter((k) => k !== screenKey)
  }

  const nextPinnedEntries = entries.filter((entry) =>
    Object.hasOwn(pinnedOverrides, entry.screenKey)
      ? pinnedOverrides[entry.screenKey] === true
      : entry.defaultPinned,
  )
  const combinedOrder = [...nextVisibleOrder, ...foreignOrder]
  return {
    pinnedOverrides,
    pinnedOrder: simplifyPinnedOrder(combinedOrder, nextPinnedEntries),
  }
}

/** Reorder pinned Activity Rail views by moving the item at `fromIndex` to `toIndex`. */
export function reorderPinnedSidebarViews(
  current: SidebarViewsPreference,
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>,
  fromIndex: number,
  toIndex: number,
): SidebarViewsPreference {
  const { pinned } = partitionSidebarViewEntries(entries, current)
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= pinned.length ||
    toIndex >= pinned.length
  ) {
    return current
  }
  const reordered = pinned.map((e) => e.screenKey)
  const [moved] = reordered.splice(fromIndex, 1)
  if (moved === undefined) return current
  reordered.splice(toIndex, 0, moved)

  const visibleKeySet = new Set(entries.map((e) => e.screenKey))
  const foreignOrder = current.pinnedOrder.filter((k) => !visibleKeySet.has(k))
  const combinedOrder = [...reordered, ...foreignOrder]

  return {
    pinnedOverrides: { ...current.pinnedOverrides },
    pinnedOrder: simplifyPinnedOrder(combinedOrder, pinned),
  }
}

/** Move a pinned screen up (`-1`) or down (`+1`) by one slot in the Activity Rail order. */
export function movePinnedSidebarViewBy(
  current: SidebarViewsPreference,
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>,
  screenKey: string,
  delta: -1 | 1,
): SidebarViewsPreference {
  const { pinned } = partitionSidebarViewEntries(entries, current)
  const fromIndex = pinned.findIndex((e) => e.screenKey === screenKey)
  if (fromIndex === -1) return current
  return reorderPinnedSidebarViews(current, entries, fromIndex, fromIndex + delta)
}

/** Load the local cold-start cache of server-authoritative UI preferences (prevents F5 default-layout flash). */
export function loadCachedUiPreferences(uiState: UiStateStore): UiPreferences {
  const raw = uiState.get<unknown>(UI_PREFERENCES_CACHE_ADDRESS, undefined, { tier: 'local' })
  return parseUiPreferencesOrNull(raw) ?? createDefaultUiPreferences()
}

/** Mirror server-authoritative (or optimistic) UI preferences into the local cold-start cache. */
export function saveCachedUiPreferences(uiState: UiStateStore, prefs: UiPreferences): void {
  uiState.set(UI_PREFERENCES_CACHE_ADDRESS, cloneUiPreferences(prefs), {
    tier: 'local',
    debounceMs: 0,
  })
}
