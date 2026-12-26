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

export interface SidebarViewItem {
  key: string
  pluginId: string
  label: string
  icon: string
  order: number
  target: Extract<ResolvedTarget, { kind: 'screen' }>
  badge?: SidebarItemBadgeSpec
}

export interface CanonicalSidebarScreenEntry extends SidebarViewItem {
  screenKey: string
  defaultPinned: boolean
}

export interface PartitionedSidebarViews {
  pinned: CanonicalSidebarScreenEntry[]
  unpinned: CanonicalSidebarScreenEntry[]
}

const UI_PREFERENCES_CACHE_ADDRESS: UiStateAddress = { owner: 'host', key: 'ui-preferences-cache' }
const compareDefault = (a: { order: number; key: string }, b: { order: number; key: string }) =>
  a.order - b.order || a.key.localeCompare(b.key)
const hasParams = (t: Extract<ResolvedTarget, { kind: 'screen' }>) =>
  t.params !== undefined && Object.keys(t.params).length > 0
const isPinnedFor = (
  entry: Pick<CanonicalSidebarScreenEntry, 'screenKey' | 'defaultPinned'>,
  overrides?: Record<string, boolean>,
) => (overrides !== undefined && Object.hasOwn(overrides, entry.screenKey) ? overrides[entry.screenKey] === true : entry.defaultPinned)

export const screenKeyOf = (pluginId: string, screenId: string): string => `${pluginId}/${screenId}`

export function isEffectiveQuickEntry(
  item: QualifiedUiSpec<SidebarItemSpec>,
  screenKey: string,
  sidebarViews?: SidebarViewsPreference,
): boolean {
  return isPinnedFor({ screenKey, defaultPinned: item.spec.quickEntry === true }, sidebarViews?.pinnedOverrides)
}

export function screenEntry(item: QualifiedUiSpec<SidebarItemSpec>, target: SidebarViewItem['target'], locale: HelmxLocale): SidebarViewItem {
  const { spec, pluginId } = item
  return {
    key: `${pluginId}/${spec.id}`, pluginId, target,
    label: resolveLocalizedText(spec.label, locale), icon: spec.icon ?? 'panel-right', order: spec.order ?? 100,
    ...(spec.badge !== undefined ? { badge: spec.badge } : {}),
  }
}

export function buildCanonicalScreenSidebarEntries(input: {
  sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  conversations: ReadonlyArray<ConversationSummary>
  locale: HelmxLocale
  plugins?: ReadonlyArray<{ id: string } & PluginActivityLike>
}): CanonicalSidebarScreenEntry[] {
  const { sidebarItems, screens, conversations, locale, plugins } = input
  const isActive = (id: string) => {
    const p = plugins?.find((x) => x.id === id)
    return p === undefined || isPluginSummaryActive(p)
  }
  const validKeys = new Set(screens.filter((s) => isActive(s.pluginId)).map((s) => screenKeyOf(s.pluginId, s.spec.id)))
  const byScreenKey = new Map<string, CanonicalSidebarScreenEntry>()
  for (const item of sidebarItems) {
    if (!item.spec.target || !isActive(item.pluginId)) continue
    const resolved = resolveTargetString(item.spec.target, conversations)
    if (resolved?.kind !== 'screen') continue
    const sKey = screenKeyOf(resolved.pluginId, resolved.screenId)
    if (!validKeys.has(sKey)) continue
    const cand: CanonicalSidebarScreenEntry = {
      ...screenEntry(item, resolved, locale), screenKey: sKey,
      defaultPinned: item.spec.quickEntry === true,
    }
    const prev = byScreenKey.get(sKey)
    // Prefer the directory, but a shortcut on any alias pins the entire screen.
    const keep = prev && (Number(hasParams(prev.target)) - Number(hasParams(resolved)) || compareDefault(prev, cand)) <= 0
    const winner = keep ? prev : cand
    winner.defaultPinned = cand.defaultPinned || !!prev?.defaultPinned
    byScreenKey.set(sKey, winner)
  }
  return Array.from(byScreenKey.values()).sort(compareDefault)
}

export function sortPinnedEntries<T extends { screenKey: string; order: number; key: string }>(
  entries: ReadonlyArray<T>,
  pinnedOrder?: readonly string[],
): T[] {
  const rank = new Map<string, number>()
  pinnedOrder?.forEach((k, i) => {
    if (k !== undefined && !rank.has(k)) rank.set(k, i)
  })
  const index = (entry: T) => rank.get(entry.screenKey) ?? pinnedOrder?.length ?? 0
  return [...entries].sort((a, b) => index(a) - index(b) || compareDefault(a, b))
}

export function partitionSidebarViewEntries(
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>,
  sidebarViews?: SidebarViewsPreference,
): PartitionedSidebarViews {
  const pinnedRaw: CanonicalSidebarScreenEntry[] = []
  const unpinned: CanonicalSidebarScreenEntry[] = []
  for (const e of entries) (isPinnedFor(e, sidebarViews?.pinnedOverrides) ? pinnedRaw : unpinned).push(e)
  return { pinned: sortPinnedEntries(pinnedRaw, sidebarViews?.pinnedOrder), unpinned: unpinned.sort(compareDefault) }
}

function simplifyPinnedOrder(nextOrder: readonly string[], pinned: ReadonlyArray<CanonicalSidebarScreenEntry>): string[] {
  const natural = [...pinned].sort(compareDefault).map((e) => e.screenKey)
  const visible = sortPinnedEntries(pinned, nextOrder).map((e) => e.screenKey)
  return visible.every((k, i) => k === natural[i]) ? foreignOrderOf(nextOrder, pinned) : [...nextOrder]
}

const foreignOrderOf = (order: readonly string[], entries: ReadonlyArray<CanonicalSidebarScreenEntry>) => {
  const known = new Set(entries.map((e) => e.screenKey))
  return order.filter((k) => !known.has(k))
}

export function toggleSidebarViewPinned(
  current: SidebarViewsPreference,
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>,
  screenKey: string,
  nextPinned: boolean,
): SidebarViewsPreference {
  const target = entries.find((e) => e.screenKey === screenKey)
  if (target === undefined) return current
  const visiblePinnedKeys = partitionSidebarViewEntries(entries, current).pinned.map((e) => e.screenKey)
  const pinnedOverrides: Record<string, boolean> = { ...current.pinnedOverrides }
  if (nextPinned === target.defaultPinned) delete pinnedOverrides[screenKey]
  else pinnedOverrides[screenKey] = nextPinned
  const nextVisible = nextPinned
    ? visiblePinnedKeys.includes(screenKey)
      ? visiblePinnedKeys
      : [...visiblePinnedKeys, screenKey]
    : visiblePinnedKeys.filter((k) => k !== screenKey)
  const nextPinnedEntries = entries.filter((e) => isPinnedFor(e, pinnedOverrides))
  return {
    pinnedOverrides,
    pinnedOrder: simplifyPinnedOrder([...nextVisible, ...foreignOrderOf(current.pinnedOrder, entries)], nextPinnedEntries),
  }
}

export function reorderPinnedSidebarViews(
  current: SidebarViewsPreference,
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>,
  fromIndex: number,
  toIndex: number,
): SidebarViewsPreference {
  const { pinned } = partitionSidebarViewEntries(entries, current)
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= pinned.length || toIndex >= pinned.length) {
    return current
  }
  const reordered = pinned.map((e) => e.screenKey)
  const [moved] = reordered.splice(fromIndex, 1)
  if (moved === undefined) return current
  reordered.splice(toIndex, 0, moved)
  return {
    pinnedOverrides: { ...current.pinnedOverrides },
    pinnedOrder: simplifyPinnedOrder([...reordered, ...foreignOrderOf(current.pinnedOrder, entries)], pinned),
  }
}

export function movePinnedSidebarViewBy(
  current: SidebarViewsPreference,
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>,
  screenKey: string,
  delta: -1 | 1,
): SidebarViewsPreference {
  const fromIndex = partitionSidebarViewEntries(entries, current).pinned.findIndex((e) => e.screenKey === screenKey)
  return fromIndex === -1 ? current : reorderPinnedSidebarViews(current, entries, fromIndex, fromIndex + delta)
}

export function loadCachedUiPreferences(uiState: UiStateStore): UiPreferences {
  return parseUiPreferencesOrNull(uiState.get<unknown>(UI_PREFERENCES_CACHE_ADDRESS, undefined, { tier: 'local' })) ?? createDefaultUiPreferences()
}

export function saveCachedUiPreferences(uiState: UiStateStore, prefs: UiPreferences): void {
  uiState.set(UI_PREFERENCES_CACHE_ADDRESS, cloneUiPreferences(prefs), { tier: 'local', debounceMs: 0 })
}
