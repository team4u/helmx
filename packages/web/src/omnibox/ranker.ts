/**
 * Pure Omnibox context-aware ranking, `surface-context` promotion, Context Pill
 * (`contextOnly`) filtering, Top-K sectioning, Sync-Upper / Async-Lower isolation,
 * empty-state curation, and single-entity setting-intent swapping (zero React / DOM deps).
 */
import { splitSearchTerms, type OmniboxSurfaceContext } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { OmniboxActiveSurfaceSpec } from './domain-module.js'
import { computeFrecencyBonus, indexFrecencyEntries, type FrecencyEntry } from './frecency.js'
import { resolveOmniboxItemDismissAction } from './item-helpers.js'
import {
  affinityRank,
  computeAffinityBonus,
  computeItemSurfaceAffinity,
  computeOpenTabBonus,
  parseOmniboxQuery,
  scoreOmniboxItem,
  type OmniboxAffinityLevel,
} from './matcher.js'
import type {
  DedicatedOmniboxScope,
  OmniboxItem,
  OmniboxScope,
  OmniboxScopeCounts,
  OmniboxSection,
  OmniboxSectionOrderKey,
  OmniboxTabGroupBucket,
  ParsedOmniboxQuery,
} from './types.js'
import type { OmniboxWorkspaceFileItem } from './workspace-files.js'

export const ALL_SCOPE_QUOTAS = {
  surfaceContext: 6,
  openTabs: 3,
  closedTabs: 2,
  pages: 5,
  commands: 4,
  conversations: 4,
  resources: 4,
  files: 5,
  messages: 4,
} as const

export const DEDICATED_SCOPE_SYNC_LIMIT = 24
export const DEDICATED_SCOPE_ASYNC_LIMIT = 24
export const CONTEXT_ONLY_SYNC_LIMIT = 24
export const CONTEXT_ONLY_ASYNC_LIMIT = 24
export const EXPANDED_SCOPE_SYNC_LIMIT = 100
export const EXPANDED_SCOPE_ASYNC_LIMIT = 100
export const EMPTY_STATE_OPEN_TABS_LIMIT = 4
export const EMPTY_STATE_CLOSED_TABS_LIMIT = 2
export const EMPTY_STATE_RECENT_PAGES_LIMIT = 3
export const EMPTY_STATE_SURFACE_CONTEXT_LIMIT = 6
export const OMNIBOX_TAB_GROUP_THRESHOLD = 4

const DEFAULT_SYNC_SECTION_ORDER: ReadonlyArray<'pages' | 'commands' | 'conversations'> = [
  'pages',
  'commands',
  'conversations',
]
const DEFAULT_ASYNC_SECTION_ORDER: ReadonlyArray<'resources' | 'files' | 'messages'> = [
  'resources',
  'files',
  'messages',
]

export interface BuildOmniboxViewInput {
  query: string
  scope: OmniboxScope
  /** Synchronous 0ms Global Activity items ordered by `needs_attention > unread_done > running`. */
  activityItems?: ReadonlyArray<OmniboxItem>
  /** Synchronous 0ms open workspace tabs in stable `strip.tabs` order (carrying `workspaceTabMruRank`). */
  openTabItems?: ReadonlyArray<OmniboxItem>
  /** Synchronous 0ms recently closed persistable workspace tabs (most recent first). */
  closedTabItems?: ReadonlyArray<OmniboxItem>
  /** Declarative semantic tab groups shared with mobile `<TabSwitcherDialog>`. */
  tabGroups?: ReadonlyArray<OmniboxTabGroupBucket>
  /** Context commands shown at top of empty state (and searchable in `commands`). */
  contextItems: ReadonlyArray<OmniboxItem>
  /** Curated recent conversations for empty state. */
  recentConversationItems: ReadonlyArray<OmniboxItem>
  /** All synchronous 0ms pages & settings items. */
  pageItems: ReadonlyArray<OmniboxItem>
  /** All synchronous 0ms command items excluding contextItems. */
  commandItems: ReadonlyArray<OmniboxItem>
  /** All synchronous 0ms local conversation items (for search & `#` browsing). */
  conversationItems: ReadonlyArray<OmniboxItem>
  /** 200ms asynchronous plugin resource items from `/api/omnibox/search`. */
  asyncPluginItems: ReadonlyArray<OmniboxItem>
  /** 200ms asynchronous workspace file items from declared `purpose: 'workspace-files'` contributors. */
  asyncFileItems?: ReadonlyArray<OmniboxWorkspaceFileItem>
  /** 200ms asynchronous FTS message items from `/api/omnibox/search`. */
  asyncMessageItems: ReadonlyArray<OmniboxItem>
  /** 0ms-debounced empty-state suggest items from `/api/omnibox/suggest`. */
  asyncSuggestItems?: ReadonlyArray<OmniboxItem>
  /** Active host surface context (optional; falls back to `activeSurfaceSpec?.surface`). */
  activeSurface?: OmniboxSurfaceContext
  /** Active surface presentation, section ordering, and empty-state curation spec. */
  activeSurfaceSpec?: OmniboxActiveSurfaceSpec
  /** Context Pill filter toggle (automatically suspended by leading `>` or `#` prefix). */
  contextOnly?: boolean
  /** When true, raises dedicated-scope and `contextOnly` display caps from 24 to 100. */
  expanded?: boolean
  /** Bounded frecency history for ranking boost + empty-state recent pages/settings recall. */
  frecencyEntries?: ReadonlyArray<FrecencyEntry>
  /** Current timestamp in ms (injectable for deterministic tests). */
  nowMs?: number
  /** Formatter for provider-by-model reverse search subtitle enrichment. */
  formatMatchedModelSubtitle?: (modelName: string, currentSubtitle?: string) => string
  /** Formatter for `surface-context` section header title (e.g. `"In Notes Library"`). */
  formatSurfaceSectionTitle?: (label: string) => string
  /** Formatter for the inline Context Pill toggle button on `surface-context` header. */
  formatFilterToSurfaceLabel?: (label: string) => string
  /** Label for the dedicated Conversations scope jump action to `#/overview?sp.q=<query>`. */
  formatOverviewFilterLabel?: () => string
  /** Label for the `activity` scope jump action to `#/overview`. */
  formatActivityOverviewLabel?: () => string
  /** Label for the `activity-done` section header batch mark-all-read action. */
  formatActivityMarkAllReadLabel?: () => string
}

export interface BuildOmniboxViewResult {
  parsed: ParsedOmniboxQuery
  effectiveScope: OmniboxScope
  effectiveContextOnly: boolean
  sections: OmniboxSection[]
  rows: OmniboxItem[]
  scopeCounts: OmniboxScopeCounts
  /** True when at least one section in the current view truncated available items below its full pool. */
  hasMoreLocal: boolean
}

interface ScoredItem {
  item: OmniboxItem
  score: number
  tier: 0 | 1 | 2 | 3
  isExactTopHit: boolean
  affinity: OmniboxAffinityLevel
  affinityRank: 0 | 1 | 2
  originalIdx: number
}

export function buildQuotaSection(input: {
  readonly key: OmniboxSection['key']
  readonly zone: OmniboxSection['zone']
  readonly items: ReadonlyArray<OmniboxItem>
  readonly quota: number
  readonly seenIds: Set<string>
  readonly sectionId?: string
  readonly title?: string
  readonly icon?: string
  readonly count?: number
  readonly viewAllScope?: OmniboxSection['viewAllScope']
  readonly filterToSurfaceAction?: OmniboxSection['filterToSurfaceAction']
  readonly directoryAction?: OmniboxSection['directoryAction']
}): OmniboxSection | null {
  if (input.quota <= 0 || input.items.length === 0) return null
  const eligible = input.items.filter((item) => !input.seenIds.has(item.id))
  if (eligible.length === 0) return null
  const picked = eligible.slice(0, input.quota)
  for (const item of picked) input.seenIds.add(item.id)
  return {
    key: input.key,
    zone: input.zone,
    items: picked,
    totalCount: eligible.length,
    ...(input.sectionId !== undefined ? { sectionId: input.sectionId } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.icon !== undefined ? { icon: input.icon } : {}),
    ...(input.count !== undefined ? { count: input.count } : {}),
    ...(input.viewAllScope !== undefined ? { viewAllScope: input.viewAllScope } : {}),
    ...(input.filterToSurfaceAction !== undefined
      ? { filterToSurfaceAction: input.filterToSurfaceAction }
      : {}),
    ...(input.directoryAction !== undefined ? { directoryAction: input.directoryAction } : {}),
  }
}

function applyIntentSwap(
  item: OmniboxItem,
  options: { inPagesScope: boolean; hasSettingIntent: boolean },
): OmniboxItem {
  const swap = item.settingIntentSwap
  if (swap === undefined) return item
  if (!options.hasSettingIntent && !(options.inPagesScope && swap.swapInPagesScope === true)) {
    return item
  }
  return {
    ...item,
    ...(swap.title !== undefined ? { title: swap.title } : {}),
    ...(swap.subtitle !== undefined ? { subtitle: swap.subtitle } : {}),
    intent: swap.intent,
    secondaryAction: swap.secondaryAction,
  }
}

function compareScoredSync(a: ScoredItem, b: ScoredItem): number {
  if (a.tier !== b.tier) return a.tier - b.tier
  if (b.score !== a.score) return b.score - a.score
  if (b.affinityRank !== a.affinityRank) return b.affinityRank - a.affinityRank
  if (a.item.conv !== undefined && b.item.conv !== undefined) {
    const aAuto = a.item.conv.ownedBy === 'helmx' ? 1 : 0
    const bAuto = b.item.conv.ownedBy === 'helmx' ? 1 : 0
    if (aAuto !== bAuto) return aAuto - bAuto
    const aArch = isConversationArchived(a.item.conv) ? 1 : 0
    const bArch = isConversationArchived(b.item.conv) ? 1 : 0
    if (aArch !== bArch) return aArch - bArch
    if (b.item.conv.updatedAt !== a.item.conv.updatedAt) {
      return b.item.conv.updatedAt - a.item.conv.updatedAt
    }
    return b.item.conv.id - a.item.conv.id
  }
  return a.originalIdx - b.originalIdx
}

function deduplicateById<T extends OmniboxItem>(items: ReadonlyArray<T>): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

/**
 * Canonical workspace tab key used for cross-section deduplication.
 * Intentionally excludes `message` hits so FTS5 message snippets inside an open
 * conversation remain visible alongside the open conversation tab itself.
 */
function dedupTabKeyOf(item: OmniboxItem): string | undefined {
  return item.kind === 'message' ? undefined : item.workspaceTabKey
}

function isItemUsed(
  item: OmniboxItem,
  usedIds: ReadonlySet<string>,
  usedTabKeys: ReadonlySet<string>,
): boolean {
  if (usedIds.has(item.id)) return true
  const tabKey = dedupTabKeyOf(item)
  return tabKey !== undefined && usedTabKeys.has(tabKey)
}

function markItemUsed(item: OmniboxItem, usedIds: Set<string>, usedTabKeys: Set<string>): void {
  usedIds.add(item.id)
  const tabKey = dedupTabKeyOf(item)
  if (tabKey !== undefined) usedTabKeys.add(tabKey)
}

function pushSimpleSection(
  sections: OmniboxSection[],
  key: OmniboxSection['key'],
  zone: OmniboxSection['zone'],
  items: OmniboxItem[],
  options?: {
    totalCount?: number
    viewAllScope?: DedicatedOmniboxScope
    directoryAction?: OmniboxSection['directoryAction']
    decoration?: Pick<OmniboxSection, 'title' | 'filterToSurfaceAction'>
  },
): void {
  if (items.length === 0) return
  sections.push({
    key,
    zone,
    items,
    totalCount: options?.totalCount ?? items.length,
    ...(options?.viewAllScope !== undefined ? { viewAllScope: options.viewAllScope } : {}),
    ...(options?.directoryAction !== undefined ? { directoryAction: options.directoryAction } : {}),
    ...options?.decoration,
  })
}

function pushTrackedQuotaSection(
  sections: OmniboxSection[],
  options: {
    key: OmniboxSection['key']
    zone: OmniboxSection['zone']
    items: ReadonlyArray<OmniboxItem>
    quota: number
    usedIds: Set<string>
    usedTabKeys: Set<string>
    mutateSeen?: boolean
    totalCountOverride?: number
    viewAllWhenTruncated?: DedicatedOmniboxScope
  },
): void {
  const preFiltered = options.items.filter((item) => {
    const tabKey = dedupTabKeyOf(item)
    return tabKey === undefined || !options.usedTabKeys.has(tabKey)
  })
  const seenIds = options.mutateSeen === false ? new Set(options.usedIds) : options.usedIds
  const section = buildQuotaSection({
    key: options.key,
    zone: options.zone,
    items: preFiltered,
    quota: options.quota,
    seenIds,
  })
  if (section === null) return
  if (options.mutateSeen !== false) {
    for (const item of section.items) {
      const tabKey = dedupTabKeyOf(item)
      if (tabKey !== undefined) options.usedTabKeys.add(tabKey)
    }
  }
  const truncated = section.totalCount > section.items.length
  sections.push({
    ...section,
    ...(options.totalCountOverride !== undefined ? { totalCount: options.totalCountOverride } : {}),
    ...(truncated && options.viewAllWhenTruncated !== undefined
      ? { viewAllScope: options.viewAllWhenTruncated }
      : {}),
  })
}

function resolveSectionOrder<T extends OmniboxSectionOrderKey>(
  sectionOrder: ReadonlyArray<OmniboxSectionOrderKey> | undefined,
  defaults: ReadonlyArray<T>,
): T[] {
  if (sectionOrder === undefined || sectionOrder.length === 0) return [...defaults]
  const allowed = new Set<OmniboxSectionOrderKey>(defaults)
  const out: T[] = []
  for (const key of sectionOrder) {
    if (allowed.has(key) && !out.includes(key as T)) out.push(key as T)
  }
  for (const fallback of defaults) {
    if (!out.includes(fallback)) out.push(fallback)
  }
  return out
}

function orderOpenTabsByMru(items: ReadonlyArray<OmniboxItem>): OmniboxItem[] {
  if (items.length <= 1) return [...items]
  return [...items].sort(
    (a, b) =>
      (a.workspaceTabMruRank ?? Number.MAX_SAFE_INTEGER) -
      (b.workspaceTabMruRank ?? Number.MAX_SAFE_INTEGER),
  )
}

function buildGroupedOpenTabSections(
  openTabItems: ReadonlyArray<OmniboxItem>,
  tabGroups: ReadonlyArray<OmniboxTabGroupBucket> | undefined,
): OmniboxSection[] {
  if (openTabItems.length === 0) return []
  if (
    tabGroups !== undefined &&
    tabGroups.length > 0 &&
    openTabItems.length >= OMNIBOX_TAB_GROUP_THRESHOLD
  ) {
    const itemByTabKey = new Map<string, OmniboxItem>()
    for (const item of openTabItems) {
      if (item.workspaceTabKey !== undefined && !itemByTabKey.has(item.workspaceTabKey)) {
        itemByTabKey.set(item.workspaceTabKey, item)
      }
    }
    const assigned = new Set<string>()
    const populated: Array<{ bucket: OmniboxTabGroupBucket; items: OmniboxItem[] }> = []
    for (const bucket of tabGroups) {
      const bucketItems: OmniboxItem[] = []
      for (const key of bucket.itemKeys) {
        if (assigned.has(key)) continue
        const found = itemByTabKey.get(key)
        if (found !== undefined) {
          assigned.add(key)
          bucketItems.push({ ...found, subtitle: found.groupedSubtitle })
        }
      }
      if (bucketItems.length > 0) populated.push({ bucket, items: bucketItems })
    }
    if (populated.length >= 2) {
      const sections: OmniboxSection[] = populated.map(({ bucket, items }) => ({
        key: 'open-tabs',
        sectionId: `open-tabs:${bucket.id}`,
        title: bucket.label,
        ...(bucket.icon !== undefined ? { icon: bucket.icon } : {}),
        count: items.length,
        zone: 'sync',
        items,
        totalCount: items.length,
        ...(bucket.directoryLabel !== undefined && bucket.directoryTarget !== undefined
          ? { directoryAction: { label: bucket.directoryLabel, target: bucket.directoryTarget } }
          : {}),
      }))
      const leftover = openTabItems.filter(
        (item) => item.workspaceTabKey === undefined || !assigned.has(item.workspaceTabKey),
      )
      if (leftover.length > 0) {
        sections.push({
          key: 'open-tabs',
          sectionId: 'open-tabs:__ungrouped',
          zone: 'sync',
          items: leftover,
          totalCount: leftover.length,
        })
      }
      return sections
    }
  }
  return [{ key: 'open-tabs', zone: 'sync', items: [...openTabItems], totalCount: openTabItems.length }]
}

function sortPluginHitsByAffinityAndScore(
  items: ReadonlyArray<OmniboxItem>,
  activeSurface: OmniboxSurfaceContext | undefined,
): Array<{ item: OmniboxItem; affinity: OmniboxAffinityLevel; rank: 0 | 1 | 2 }> {
  return deduplicateById(items)
    .map((item, idx) => {
      const affinity = computeItemSurfaceAffinity(item, activeSurface)
      return { item, idx, affinity, rank: affinityRank(affinity), score: item.providerScore ?? 0 }
    })
    .sort((a, b) => b.rank - a.rank || b.score - a.score || a.idx - b.idx)
    .map(({ item, affinity, rank }) => ({ item, affinity, rank }))
}

function buildSurfaceSectionDecoration(
  input: BuildOmniboxViewInput,
  includeFilterButton: boolean,
): Pick<OmniboxSection, 'title' | 'filterToSurfaceAction'> {
  const label = input.activeSurfaceSpec?.label?.trim()
  if (label === undefined || label === '') return {}
  const title =
    input.formatSurfaceSectionTitle !== undefined ? input.formatSurfaceSectionTitle(label) : label
  const canFilter = includeFilterButton && input.activeSurfaceSpec?.filterable !== false
  return {
    title,
    ...(canFilter
      ? {
          filterToSurfaceAction: {
            label:
              input.formatFilterToSurfaceLabel !== undefined
                ? input.formatFilterToSurfaceLabel(label)
                : label,
          },
        }
      : {}),
  }
}

function pickExactTopHitSection(
  parsed: ParsedOmniboxQuery,
  sources: {
    conversations: ReadonlyArray<ScoredItem>
    commands: ReadonlyArray<ScoredItem>
    pages: ReadonlyArray<ScoredItem>
    tabs: ReadonlyArray<ScoredItem>
  },
  usedIds: Set<string>,
  usedTabKeys: Set<string>,
): OmniboxSection | null {
  const candidates: Array<{ source: keyof typeof sources; entry: ScoredItem }> = []
  for (const source of ['conversations', 'commands', 'pages', 'tabs'] as const) {
    const head = sources[source][0]
    if (head?.isExactTopHit) candidates.push({ source, entry: head })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => {
    if (parsed.exactConversationId !== null || parsed.numericId !== null) {
      if (a.source === 'conversations' && b.source !== 'conversations') return -1
      if (b.source === 'conversations' && a.source !== 'conversations') return 1
    }
    if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score
    return b.entry.affinityRank - a.entry.affinityRank
  })
  const winner = candidates[0]!.entry.item
  markItemUsed(winner, usedIds, usedTabKeys)
  return {
    key: 'top-hit',
    zone: 'top',
    items: [{ ...winner, group: 'top-hit' }],
    totalCount: 1,
  }
}

const ACTIVITY_GROUP_ORDER: ReadonlyArray<'activity-needs' | 'activity-done' | 'activity-running'> = [
  'activity-needs',
  'activity-done',
  'activity-running',
]

function buildActivityBucketSections(
  items: ReadonlyArray<OmniboxItem>,
  overviewAction?: OmniboxSection['directoryAction'],
  markAllDoneReadLabel?: string,
): OmniboxSection[] {
  if (items.length === 0) return []
  const byGroup = new Map<'activity-needs' | 'activity-done' | 'activity-running', OmniboxItem[]>([
    ['activity-needs', []],
    ['activity-done', []],
    ['activity-running', []],
  ])
  for (const item of items) {
    const key =
      item.group === 'activity-needs' || item.group === 'activity-done' || item.group === 'activity-running'
        ? item.group
        : item.activity?.bucket === 'needs_attention'
          ? 'activity-needs'
          : item.activity?.bucket === 'unread_done'
            ? 'activity-done'
            : 'activity-running'
    byGroup.get(key)!.push(item)
  }
  const out: OmniboxSection[] = []
  let attachedOverview = false
  for (const key of ACTIVITY_GROUP_ORDER) {
    const bucketItems = byGroup.get(key)!
    if (bucketItems.length === 0) continue
    const directoryAction = !attachedOverview ? overviewAction : undefined
    if (directoryAction !== undefined) attachedOverview = true
    const sectionAction: OmniboxSection['sectionAction'] =
      key === 'activity-done' &&
      markAllDoneReadLabel !== undefined &&
      bucketItems.some((item) => resolveOmniboxItemDismissAction(item) !== null)
        ? { id: 'mark-all-done-read', label: markAllDoneReadLabel }
        : undefined
    out.push({
      key,
      zone: 'sync',
      items: bucketItems,
      count: bucketItems.length,
      totalCount: bucketItems.length,
      ...(directoryAction !== undefined ? { directoryAction } : {}),
      ...(sectionAction !== undefined ? { sectionAction } : {}),
    })
  }
  return out
}

function appendDedicatedScopeSections(
  sections: OmniboxSection[],
  scope: Exclude<OmniboxScope, 'all'>,
  pools: {
    activity: ReadonlyArray<ScoredItem>
    openTabs: ReadonlyArray<ScoredItem>
    closedTabs: ReadonlyArray<ScoredItem>
    pages: ReadonlyArray<ScoredItem>
    extraOpenPageTabs: ReadonlyArray<ScoredItem>
    commands: ReadonlyArray<ScoredItem>
    conversations: ReadonlyArray<ScoredItem>
    asyncPages: ReadonlyArray<OmniboxItem>
    asyncFiles: ReadonlyArray<OmniboxItem>
    asyncCommands: ReadonlyArray<OmniboxItem>
    messages: ReadonlyArray<OmniboxItem>
  },
  limits: { sync: number; async: number; useSlicedTotalCount: boolean },
  overviewDirectoryAction?: OmniboxSection['directoryAction'],
  activityOverviewAction?: OmniboxSection['directoryAction'],
  markAllDoneReadLabel?: string,
): boolean {
  let truncated = false
  const pushScored = (
    key: OmniboxSection['key'],
    list: ReadonlyArray<ScoredItem>,
    directoryAction?: OmniboxSection['directoryAction'],
  ) => {
    const items = list.slice(0, limits.sync).map((s) => s.item)
    if (list.length > items.length) truncated = true
    pushSimpleSection(sections, key, 'sync', items, {
      totalCount: limits.useSlicedTotalCount ? items.length : list.length,
      ...(directoryAction !== undefined ? { directoryAction } : {}),
    })
  }
  const pushAsync = (
    key: OmniboxSection['key'],
    list: ReadonlyArray<OmniboxItem>,
    directoryAction?: OmniboxSection['directoryAction'],
  ) => {
    const items = list.slice(0, limits.async)
    if (list.length > items.length) truncated = true
    pushSimpleSection(sections, key, 'async', items, {
      totalCount: limits.useSlicedTotalCount ? items.length : list.length,
      ...(directoryAction !== undefined ? { directoryAction } : {}),
    })
  }

  if (scope === 'activity') {
    const sliced = pools.activity.slice(0, limits.sync).map((s) => s.item)
    if (pools.activity.length > sliced.length) truncated = true
    sections.push(...buildActivityBucketSections(sliced, activityOverviewAction, markAllDoneReadLabel))
  } else if (scope === 'tabs') {
    pushScored('open-tabs', pools.openTabs)
    pushScored('closed-tabs', pools.closedTabs)
  } else if (scope === 'pages') {
    const combined = [...pools.extraOpenPageTabs, ...pools.pages].sort(compareScoredSync)
    pushScored('pages', combined)
    pushAsync('resources', pools.asyncPages)
    pushAsync('files', pools.asyncFiles)
  } else if (scope === 'commands') {
    pushScored('commands', pools.commands)
    pushAsync('resources', pools.asyncCommands)
  } else {
    const convAction = pools.conversations.length > 0 ? overviewDirectoryAction : undefined
    const msgAction = pools.conversations.length === 0 ? overviewDirectoryAction : undefined
    pushScored('conversations', pools.conversations, convAction)
    pushAsync('messages', pools.messages, msgAction)
  }
  return truncated
}

function finalizeView(
  parsed: ParsedOmniboxQuery,
  effectiveContextOnly: boolean,
  sections: OmniboxSection[],
  scopeCounts: OmniboxScopeCounts,
  hasMoreLocal = false,
): BuildOmniboxViewResult {
  return {
    parsed,
    effectiveScope: parsed.effectiveScope,
    effectiveContextOnly,
    sections,
    rows: sections.flatMap((s) => s.items),
    scopeCounts,
    hasMoreLocal,
  }
}

function buildEmptyStateView(
  input: BuildOmniboxViewInput,
  parsed: ParsedOmniboxQuery,
  activeSurface: OmniboxSurfaceContext | undefined,
  effectiveContextOnly: boolean,
  frecencyEntries: ReadonlyArray<FrecencyEntry>,
): BuildOmniboxViewResult {
  const activityItems = deduplicateById(input.activityItems ?? [])
  const activityOverviewAction: OmniboxSection['directoryAction'] =
    activeSurface?.kind !== 'overview' && input.formatActivityOverviewLabel !== undefined
      ? {
          label: input.formatActivityOverviewLabel(),
          target: { kind: 'overview' },
        }
      : undefined
  const openTabItems = deduplicateById(input.openTabItems ?? [])
  const closedTabItems = deduplicateById(input.closedTabItems ?? [])
  const sortedSuggestEntries = sortPluginHitsByAffinityAndScore(
    input.asyncSuggestItems ?? [],
    activeSurface,
  )
  const suggestItems = sortedSuggestEntries.map((entry) => entry.item)
  const syncLimit = input.expanded === true ? EXPANDED_SCOPE_SYNC_LIMIT : DEDICATED_SCOPE_SYNC_LIMIT
  const contextSyncLimit = input.expanded === true ? EXPANDED_SCOPE_SYNC_LIMIT : CONTEXT_ONLY_SYNC_LIMIT

  if (effectiveContextOnly && activeSurface !== undefined) {
    const onSurface = (item: OmniboxItem) =>
      computeItemSurfaceAffinity(item, activeSurface) !== 'none'
    const surfaceActivityItems = activityItems.filter(onSurface)
    const surfaceOpenTabs = openTabItems.filter(onSurface)
    const surfaceClosedTabs = closedTabItems.filter(onSurface)
    const surfaceContextCmds = deduplicateById(input.contextItems.filter(onSurface))
    const matchedSuggest = sortedSuggestEntries
      .filter((entry) => entry.affinity !== 'none')
      .map((entry) => entry.item)
    const curatedEmpty = (input.activeSurfaceSpec?.emptyStateItems ?? []).filter(onSurface)
    const surfacePages = input.pageItems.filter(onSurface)
    const surfaceCommands = input.commandItems.filter(onSurface)
    const surfaceConversations = input.conversationItems.filter(onSurface)

    const usedCmdIds = new Set(surfaceContextCmds.map((item) => item.id))
    const usedSurfaceTabKeys = new Set<string>()
    const allSurfaceContextual: OmniboxItem[] = []
    for (const item of deduplicateById([
      ...orderOpenTabsByMru(surfaceOpenTabs).filter((tab) => tab.workspaceTabActive !== true),
      ...matchedSuggest,
      ...curatedEmpty,
      ...surfacePages,
      ...surfaceCommands,
      ...surfaceConversations,
    ])) {
      if (isItemUsed(item, usedCmdIds, usedSurfaceTabKeys)) continue
      markItemUsed(item, usedCmdIds, usedSurfaceTabKeys)
      allSurfaceContextual.push(item)
    }

    const pagesPool = deduplicateById([
      ...matchedSuggest.filter((item) => item.scope === 'pages'),
      ...curatedEmpty.filter((item) => item.scope === 'pages'),
      ...surfacePages,
    ])
    const commandsPool = deduplicateById([
      ...surfaceContextCmds,
      ...matchedSuggest.filter((item) => item.scope === 'commands'),
      ...curatedEmpty.filter((item) => item.scope === 'commands'),
      ...surfaceCommands,
    ])
    const conversationsPool = deduplicateById([
      ...curatedEmpty.filter((item) => item.scope === 'conversations'),
      ...surfaceConversations,
    ])
    const allContextualSlice = allSurfaceContextual.slice(
      0,
      Math.max(0, contextSyncLimit - surfaceContextCmds.length),
    )

    const scopeCounts: OmniboxScopeCounts = {
      all: surfaceContextCmds.length + allContextualSlice.length,
      activity: surfaceActivityItems.length,
      tabs: surfaceOpenTabs.length,
      pages: pagesPool.length,
      commands: commandsPool.length,
      conversations: conversationsPool.length,
    }

    const sections: OmniboxSection[] = []
    let hasMoreLocal = false
    if (parsed.effectiveScope === 'all') {
      hasMoreLocal = allSurfaceContextual.length > allContextualSlice.length
      pushSimpleSection(sections, 'context', 'sync', surfaceContextCmds)
      pushSimpleSection(sections, 'surface-context', 'sync', allContextualSlice, {
        decoration: buildSurfaceSectionDecoration(input, false),
      })
    } else if (parsed.effectiveScope === 'activity') {
      const sliced = surfaceActivityItems.slice(0, contextSyncLimit)
      hasMoreLocal = surfaceActivityItems.length > sliced.length
      sections.push(
        ...buildActivityBucketSections(
          sliced,
          activityOverviewAction,
          input.formatActivityMarkAllReadLabel?.(),
        ),
      )
    } else if (parsed.effectiveScope === 'tabs') {
      sections.push(...buildGroupedOpenTabSections(surfaceOpenTabs, input.tabGroups))
      pushSimpleSection(sections, 'closed-tabs', 'sync', surfaceClosedTabs)
    } else if (parsed.effectiveScope === 'pages') {
      const swapOpts = { inPagesScope: true, hasSettingIntent: false }
      const sliced = pagesPool.map((item) => applyIntentSwap(item, swapOpts)).slice(0, contextSyncLimit)
      hasMoreLocal = pagesPool.length > sliced.length
      pushSimpleSection(sections, 'pages', 'sync', sliced)
    } else if (parsed.effectiveScope === 'commands') {
      const sliced = commandsPool.slice(0, contextSyncLimit)
      hasMoreLocal = commandsPool.length > sliced.length
      pushSimpleSection(sections, 'commands', 'sync', sliced)
    } else {
      const sliced = conversationsPool.slice(0, contextSyncLimit)
      hasMoreLocal = conversationsPool.length > sliced.length
      pushSimpleSection(sections, 'conversations', 'sync', sliced)
    }
    return finalizeView(parsed, effectiveContextOnly, sections, scopeCounts, hasMoreLocal)
  }

  const pageById = new Map(input.pageItems.map((item) => [item.id, item]))
  const recentPageItems: OmniboxItem[] = []
  for (const entry of frecencyEntries) {
    if (recentPageItems.length >= EMPTY_STATE_RECENT_PAGES_LIMIT) break
    const matched = pageById.get(entry.id)
    if (matched === undefined || matched.recentEligible === false) continue
    recentPageItems.push({ ...matched, group: 'recent' })
  }

  const allCommandItems = deduplicateById([...input.contextItems, ...input.commandItems])
  const emptyQuickPages = input.pageItems.filter((item) => item.emptyStateVisible === true)
  const emptyQuickCommands = input.commandItems.filter((item) => item.emptyStateVisible === true)

  // Priority deduplication for empty-state `all`: open-tabs -> context -> surface-context -> recent -> quick
  const usedIds = new Set<string>()
  const usedTabKeys = new Set<string>()
  const takeUnique = (items: ReadonlyArray<OmniboxItem>, limit?: number): OmniboxItem[] => {
    const filtered = deduplicateById(items).filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
    const picked = limit !== undefined ? filtered.slice(0, limit) : filtered
    for (const item of picked) markItemUsed(item, usedIds, usedTabKeys)
    return picked
  }

  const visibleEmptyOpenTabs = takeUnique(
    orderOpenTabsByMru(openTabItems).filter((item) => item.workspaceTabActive !== true),
    EMPTY_STATE_OPEN_TABS_LIMIT,
  )
  const contextDedup = takeUnique(input.contextItems)
  const surfaceContextItems =
    activeSurface !== undefined
      ? takeUnique(
          [...suggestItems, ...(input.activeSurfaceSpec?.emptyStateItems ?? [])],
          EMPTY_STATE_SURFACE_CONTEXT_LIMIT,
        )
      : []
  const recentCombined = takeUnique([...input.recentConversationItems, ...recentPageItems])
  const visibleEmptyClosedTabs = takeUnique(closedTabItems, EMPTY_STATE_CLOSED_TABS_LIMIT)
  const quickCombined = takeUnique([...emptyQuickPages, ...emptyQuickCommands])

  const scopeCounts: OmniboxScopeCounts = {
    all:
      visibleEmptyOpenTabs.length +
      contextDedup.length +
      surfaceContextItems.length +
      recentCombined.length +
      visibleEmptyClosedTabs.length +
      quickCombined.length,
    activity: activityItems.length,
    tabs: openTabItems.length,
    pages: input.pageItems.length,
    commands: allCommandItems.length,
    conversations: input.conversationItems.length,
  }

  const sections: OmniboxSection[] = []
  let hasMoreLocal = false
  if (parsed.effectiveScope === 'all') {
    pushSimpleSection(sections, 'open-tabs', 'sync', visibleEmptyOpenTabs, {
      totalCount: openTabItems.length,
      ...(openTabItems.length > visibleEmptyOpenTabs.length ? { viewAllScope: 'tabs' as const } : {}),
    })
    pushSimpleSection(sections, 'context', 'sync', contextDedup)
    pushSimpleSection(sections, 'surface-context', 'sync', surfaceContextItems, {
      decoration: buildSurfaceSectionDecoration(input, true),
    })
    pushSimpleSection(sections, 'recent', 'sync', recentCombined)
    pushSimpleSection(sections, 'closed-tabs', 'sync', visibleEmptyClosedTabs, {
      totalCount: closedTabItems.length,
      ...(closedTabItems.length > visibleEmptyClosedTabs.length ? { viewAllScope: 'tabs' as const } : {}),
    })
    pushSimpleSection(sections, 'quick', 'sync', quickCombined)
  } else if (parsed.effectiveScope === 'activity') {
    const sliced = activityItems.slice(0, syncLimit)
    hasMoreLocal = activityItems.length > sliced.length
    sections.push(
      ...buildActivityBucketSections(
        sliced,
        activityOverviewAction,
        input.formatActivityMarkAllReadLabel?.(),
      ),
    )
  } else if (parsed.effectiveScope === 'tabs') {
    sections.push(...buildGroupedOpenTabSections(openTabItems, input.tabGroups))
    pushSimpleSection(sections, 'closed-tabs', 'sync', closedTabItems)
  } else if (parsed.effectiveScope === 'pages') {
    const swapOpts = { inPagesScope: true, hasSettingIntent: false }
    const swappedPages = input.pageItems.map((item) => applyIntentSwap(item, swapOpts))
    const prioritizedAll = deduplicateById([
      ...recentPageItems.map((item) => applyIntentSwap(item, swapOpts)),
      ...swappedPages.filter((item) => item.emptyStateVisible === true),
      ...swappedPages,
    ])
    const prioritized = prioritizedAll.slice(0, syncLimit)
    hasMoreLocal = prioritizedAll.length > prioritized.length
    pushSimpleSection(sections, 'pages', 'sync', prioritized, { totalCount: input.pageItems.length })
  } else if (parsed.effectiveScope === 'commands') {
    const sliced = allCommandItems.slice(0, syncLimit)
    hasMoreLocal = allCommandItems.length > sliced.length
    pushSimpleSection(sections, 'commands', 'sync', sliced, {
      totalCount: allCommandItems.length,
    })
  } else {
    const convAll = deduplicateById([
      ...input.recentConversationItems,
      ...input.conversationItems,
    ])
    const convBrowse = convAll.slice(0, syncLimit)
    hasMoreLocal = convAll.length > convBrowse.length
    pushSimpleSection(sections, 'conversations', 'sync', convBrowse, {
      totalCount: input.conversationItems.length,
    })
  }

  return finalizeView(parsed, effectiveContextOnly, sections, scopeCounts, hasMoreLocal)
}

export function buildOmniboxView(input: BuildOmniboxViewInput): BuildOmniboxViewResult {
  const nowMs = input.nowMs ?? Date.now()
  const frecencyEntries = input.frecencyEntries ?? []
  const parsed = parseOmniboxQuery(input.query, input.scope)
  const activeSurface = input.activeSurface ?? input.activeSurfaceSpec?.surface
  const effectiveContextOnly =
    input.contextOnly === true && parsed.prefixMode === null && activeSurface !== undefined

  if (parsed.searchText === '') {
    return buildEmptyStateView(input, parsed, activeSurface, effectiveContextOnly, frecencyEntries)
  }

  const activityItems = deduplicateById(input.activityItems ?? [])
  const activityOverviewAction: OmniboxSection['directoryAction'] =
    activeSurface?.kind !== 'overview' && input.formatActivityOverviewLabel !== undefined
      ? {
          label: input.formatActivityOverviewLabel(),
          target: { kind: 'overview' },
        }
      : undefined
  const openTabItems = deduplicateById(input.openTabItems ?? [])
  const closedTabItems = deduplicateById(input.closedTabItems ?? [])
  const frecencyById = indexFrecencyEntries(frecencyEntries)
  const pageSwapOpts = {
    inPagesScope: parsed.effectiveScope === 'pages',
    hasSettingIntent: parsed.hasSettingIntent,
  }

  const scoreList = (
    items: ReadonlyArray<OmniboxItem>,
    swapOpts: { inPagesScope: boolean; hasSettingIntent: boolean } | null,
  ): ScoredItem[] => {
    const scored: ScoredItem[] = []
    items.forEach((rawItem, originalIdx) => {
      const item = swapOpts !== null ? applyIntentSwap(rawItem, swapOpts) : rawItem
      const affinity = computeItemSurfaceAffinity(item, activeSurface)
      const match = scoreOmniboxItem(
        item,
        parsed,
        computeFrecencyBonus(frecencyById.get(item.id), nowMs),
        computeAffinityBonus(affinity),
        computeOpenTabBonus(item.workspaceTabMruRank),
      )
      if (match === null) return
      const enrichedSubtitle =
        match.matchedModelName !== undefined && input.formatMatchedModelSubtitle !== undefined
          ? input.formatMatchedModelSubtitle(match.matchedModelName, item.subtitle)
          : item.subtitle
      scored.push({
        item: {
          ...item,
          ...(enrichedSubtitle !== undefined ? { subtitle: enrichedSubtitle } : {}),
          titleHighlights: match.titleHighlights,
          ...(match.subtitleHighlights !== undefined ? { subtitleHighlights: match.subtitleHighlights } : {}),
        },
        score: match.score,
        tier: match.tier,
        isExactTopHit: match.isExactTopHit,
        affinity,
        affinityRank: affinityRank(affinity),
        originalIdx,
      })
    })
    return scored.sort(compareScoredSync)
  }

  const allScoredActivity = scoreList(activityItems, null)
  const allScoredOpenTabs = scoreList(openTabItems, null)
  const allScoredClosedTabs = scoreList(closedTabItems, null)
  const allScoredPages = scoreList(input.pageItems, pageSwapOpts)
  const allScoredCommands = scoreList(
    deduplicateById([...input.contextItems, ...input.commandItems]),
    null,
  )
  const allScoredConversations = scoreList(input.conversationItems, null)

  const collectTabKeys = (entries: ReadonlyArray<ScoredItem>) =>
    new Set(
      entries
        .map((entry) => entry.item.workspaceTabKey)
        .filter((k): k is string => k !== undefined),
    )

  // Non-canonical open multi-doc plugin tabs (e.g. open Note docs) are not in `pageItems`,
  // so surface them in `pages` scope at 0ms and deduplicate matching async plugin hits.
  const canonicalPageTabKeys = collectTabKeys(allScoredPages)
  const canonicalConvTabKeys = collectTabKeys(allScoredConversations)
  const extraOpenPageTabs = allScoredOpenTabs.filter((entry) => {
    const key = entry.item.workspaceTabKey
    return key !== undefined && key.startsWith('screen:') && !canonicalPageTabKeys.has(key)
  })
  const extraOpenPageTabKeys = collectTabKeys(extraOpenPageTabs)
  const extraNonCanonicalOpenTabCount = allScoredOpenTabs.filter((entry) => {
    const key = entry.item.workspaceTabKey
    return (
      key === undefined ||
      (!canonicalPageTabKeys.has(key) &&
        !canonicalConvTabKeys.has(key) &&
        !extraOpenPageTabKeys.has(key))
    )
  }).length
  const extraNonCanonicalClosedTabCount = allScoredClosedTabs.filter((entry) => {
    const key = entry.item.workspaceTabKey
    return (
      key === undefined ||
      (!canonicalPageTabKeys.has(key) &&
        !canonicalConvTabKeys.has(key) &&
        !extraOpenPageTabKeys.has(key))
    )
  }).length

  const sortedPluginEntries = sortPluginHitsByAffinityAndScore(input.asyncPluginItems, activeSurface)
  const scoredFileEntries = deduplicateById(input.asyncFileItems ?? [])
    .map((item, idx): ScoredItem | null => {
      const affinity = computeItemSurfaceAffinity(item, activeSurface)
      const frecencyBonus = computeFrecencyBonus(frecencyById.get(item.id), nowMs)
      const affinityBonus = computeAffinityBonus(affinity)
      const match = scoreOmniboxItem(item, parsed, frecencyBonus, affinityBonus, 0)
      // Snapshots and carried prefix results need a local match for the current query.
      if (match === null && item.serverQuery !== parsed.searchText) return null
      if (match !== null) {
        return {
          item: {
            ...item,
            titleHighlights: match.titleHighlights,
            ...(match.subtitleHighlights !== undefined ? { subtitleHighlights: match.subtitleHighlights } : {}),
          },
          score: match.score,
          tier: match.tier,
          isExactTopHit: match.isExactTopHit,
          affinity,
          affinityRank: affinityRank(affinity),
          originalIdx: idx,
        }
      }
      return {
        item,
        score: 520 + frecencyBonus + affinityBonus,
        tier: 2,
        isExactTopHit: false,
        affinity,
        affinityRank: affinityRank(affinity),
        originalIdx: idx,
      }
    })
    .filter((entry) => entry !== null)
    .sort(compareScoredSync)

  // Deduplicate async FTS message hits against local conversation matches and strict `#<id>` pins.
  const matchedLocalConvIds = new Set(
    allScoredConversations
      .map((entry) => entry.item.conv?.id)
      .filter((id): id is number => id !== undefined),
  )
  const dedupMessageEntries: Array<{
    item: OmniboxItem
    affinity: OmniboxAffinityLevel
    rank: 0 | 1 | 2
    idx: number
  }> = []
  const seenMessageIds = new Set<string>()
  input.asyncMessageItems.forEach((item, idx) => {
    if (seenMessageIds.has(item.id)) return
    const navConv =
      item.intent.type === 'navigate' && item.intent.target.kind === 'conversation'
        ? item.intent
        : null
    if (parsed.exactConversationId !== null) {
      if (navConv === null || (navConv.target.kind === 'conversation' && navConv.target.conversationId !== parsed.exactConversationId)) {
        return
      }
    }
    if (
      navConv !== null &&
      navConv.target.kind === 'conversation' &&
      !navConv.highlightEntryId &&
      matchedLocalConvIds.has(navConv.target.conversationId)
    ) {
      return
    }
    seenMessageIds.add(item.id)
    const affinity = computeItemSurfaceAffinity(item, activeSurface)
    dedupMessageEntries.push({ item, affinity, rank: affinityRank(affinity), idx })
  })
  dedupMessageEntries.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank
    return a.idx - b.idx
  })

  const syncSectionOrder = resolveSectionOrder(
    input.activeSurfaceSpec?.sectionOrder,
    DEFAULT_SYNC_SECTION_ORDER,
  )
  const asyncSectionOrder = resolveSectionOrder(
    input.activeSurfaceSpec?.sectionOrder,
    DEFAULT_ASYNC_SECTION_ORDER,
  )

  const contextSyncLimit = input.expanded === true ? EXPANDED_SCOPE_SYNC_LIMIT : CONTEXT_ONLY_SYNC_LIMIT
  const contextAsyncLimit = input.expanded === true ? EXPANDED_SCOPE_ASYNC_LIMIT : CONTEXT_ONLY_ASYNC_LIMIT
  const dedicatedSyncLimit = input.expanded === true ? EXPANDED_SCOPE_SYNC_LIMIT : DEDICATED_SCOPE_SYNC_LIMIT
  const dedicatedAsyncLimit = input.expanded === true ? EXPANDED_SCOPE_ASYNC_LIMIT : DEDICATED_SCOPE_ASYNC_LIMIT
  const overviewFilterQuery = splitSearchTerms(parsed.searchText).join(' ').trim()
  const overviewDirectoryAction: OmniboxSection['directoryAction'] =
    overviewFilterQuery !== '' &&
    parsed.exactConversationId === null &&
    input.formatOverviewFilterLabel !== undefined
      ? {
          label: input.formatOverviewFilterLabel(),
          target: { kind: 'overview', params: { q: overviewFilterQuery } },
        }
      : undefined

  // Context Pill (`contextOnly`) mode: strictly active-surface items, up to 24 (or 100 expanded) sync + async, NO fake total count.
  if (effectiveContextOnly && activeSurface !== undefined) {
    const keepAffinity = <T extends { affinity: OmniboxAffinityLevel }>(list: ReadonlyArray<T>) =>
      list.filter((entry) => entry.affinity !== 'none')
    const filteredActivity = keepAffinity(allScoredActivity)
    const filteredOpenTabs = keepAffinity(allScoredOpenTabs)
    const filteredClosedTabs = keepAffinity(allScoredClosedTabs)
    const filteredPages = keepAffinity(allScoredPages)
    const filteredExtraOpenPageTabs = keepAffinity(extraOpenPageTabs)
    const filteredCommands = keepAffinity(allScoredCommands)
    const filteredConversations = keepAffinity(allScoredConversations)
    const filteredPlugins = keepAffinity(sortedPluginEntries).map((e) => e.item)
    const filteredFiles = keepAffinity(scoredFileEntries).map((e) => e.item)
    const filteredMessages = keepAffinity(dedupMessageEntries).map((e) => e.item)

    const filteredExtraPageKeys = collectTabKeys(filteredExtraOpenPageTabs)
    const filteredAsyncPages = filteredPlugins.filter(
      (item) =>
        item.scope === 'pages' &&
        (item.workspaceTabKey === undefined || !filteredExtraPageKeys.has(item.workspaceTabKey)),
    )
    const filteredAsyncCommands = filteredPlugins.filter((item) => item.scope === 'commands')

    const pagesTotal =
      filteredPages.length + filteredExtraOpenPageTabs.length + filteredAsyncPages.length + filteredFiles.length
    const commandsTotal = filteredCommands.length + filteredAsyncCommands.length
    const conversationsTotal = filteredConversations.length + filteredMessages.length
    const scopeCounts: OmniboxScopeCounts = {
      all: pagesTotal + commandsTotal + conversationsTotal,
      activity: filteredActivity.length,
      tabs: filteredOpenTabs.length + filteredClosedTabs.length,
      pages: pagesTotal,
      commands: commandsTotal,
      conversations: conversationsTotal,
    }

    const sections: OmniboxSection[] = []
    let hasMoreLocal = false
    if (parsed.effectiveScope === 'all') {
      const usedIds = new Set<string>()
      const usedTabKeys = new Set<string>()
      const topHit = pickExactTopHitSection(
        parsed,
        {
          conversations: filteredConversations,
          commands: filteredCommands,
          pages: filteredPages,
          tabs: filteredOpenTabs,
        },
        usedIds,
        usedTabKeys,
      )
      if (topHit !== null) sections.push(topHit)

      const combinedSync: ScoredItem[] = []
      for (const list of [filteredOpenTabs, filteredPages, filteredCommands, filteredConversations]) {
        for (const entry of list) {
          if (isItemUsed(entry.item, usedIds, usedTabKeys)) continue
          markItemUsed(entry.item, usedIds, usedTabKeys)
          combinedSync.push(entry)
        }
      }
      combinedSync.sort(compareScoredSync)
      const visibleSync = combinedSync.slice(0, contextSyncLimit)
      if (combinedSync.length > visibleSync.length) hasMoreLocal = true
      pushSimpleSection(
        sections,
        'surface-context',
        'sync',
        visibleSync.map((entry) => entry.item),
        { decoration: buildSurfaceSectionDecoration(input, false) },
      )

      for (const asyncKey of asyncSectionOrder) {
        const pool =
          asyncKey === 'resources'
            ? filteredPlugins
            : asyncKey === 'files'
              ? filteredFiles
              : filteredMessages
        const available = pool.filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
        const visible = available.slice(0, contextAsyncLimit)
        if (available.length > visible.length) hasMoreLocal = true
        pushSimpleSection(sections, asyncKey, 'async', visible)
      }
    } else {
      hasMoreLocal = appendDedicatedScopeSections(
        sections,
        parsed.effectiveScope,
        {
          activity: filteredActivity,
          openTabs: filteredOpenTabs,
          closedTabs: filteredClosedTabs,
          pages: filteredPages,
          extraOpenPageTabs: filteredExtraOpenPageTabs,
          commands: filteredCommands,
          conversations: filteredConversations,
          asyncPages: filteredAsyncPages,
          asyncFiles: filteredFiles,
          asyncCommands: filteredAsyncCommands,
          messages: filteredMessages,
        },
        { sync: contextSyncLimit, async: contextAsyncLimit, useSlicedTotalCount: true },
        overviewDirectoryAction,
        activityOverviewAction,
        input.formatActivityMarkAllReadLabel?.(),
      )
    }
    return finalizeView(parsed, effectiveContextOnly, sections, scopeCounts, hasMoreLocal)
  }

  // Normal mode (`effectiveContextOnly === false`)
  const sortedPluginItems = sortedPluginEntries.map((entry) => entry.item)
  const sortedFileItems = scoredFileEntries.map((entry) => entry.item)
  const dedupAsyncPagePluginItems = sortedPluginItems.filter(
    (item) =>
      item.scope === 'pages' &&
      (item.workspaceTabKey === undefined || !extraOpenPageTabKeys.has(item.workspaceTabKey)),
  )
  const asyncCommandPluginItems = sortedPluginItems.filter((item) => item.scope === 'commands')
  const dedupMessages = dedupMessageEntries.map((entry) => entry.item)

  const pagesTotal =
    allScoredPages.length + extraOpenPageTabs.length + dedupAsyncPagePluginItems.length + sortedFileItems.length
  const commandsTotal = allScoredCommands.length + asyncCommandPluginItems.length
  const conversationsTotal = allScoredConversations.length + dedupMessages.length
  const scopeCounts: OmniboxScopeCounts = {
    all:
      pagesTotal +
      commandsTotal +
      conversationsTotal +
      extraNonCanonicalOpenTabCount +
      extraNonCanonicalClosedTabCount,
    activity: allScoredActivity.length,
    tabs: allScoredOpenTabs.length + allScoredClosedTabs.length,
    pages: pagesTotal,
    commands: commandsTotal,
    conversations: conversationsTotal,
  }

  const sections: OmniboxSection[] = []
  let hasMoreLocal = false
  if (parsed.effectiveScope === 'all') {
    const usedIds = new Set<string>()
    const usedTabKeys = new Set<string>()

    // 1. Optional Top Hit (0-1, ONLY on synchronous Tier 0 exact match — NEVER stolen by async!)
    const topHit = pickExactTopHitSection(
      parsed,
      {
        conversations: allScoredConversations,
        commands: allScoredCommands,
        pages: allScoredPages,
        tabs: allScoredOpenTabs,
      },
      usedIds,
      usedTabKeys,
    )
    if (topHit !== null) sections.push(topHit)

    // 2. Prominent `surface-context` section (quota 6, deduplicated from lower sections)
    if (activeSurface !== undefined) {
      interface SurfaceCandidate {
        item: OmniboxItem
        rank: 1 | 2
        isAsync: boolean
        tier: number
        score: number
        orderIdx: number
      }
      const surfaceCandidates: SurfaceCandidate[] = []
      const seenSurfaceIds = new Set<string>(usedIds)
      const seenSurfaceTabKeys = new Set<string>(usedTabKeys)
      let seq = 0

      for (const list of [allScoredOpenTabs, allScoredPages, allScoredCommands, allScoredConversations]) {
        for (const entry of list) {
          if (entry.affinity === 'none' || isItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)) {
            continue
          }
          // On `overview`, keep broad conversation hits in dedicated sections so overview buckets shine.
          if (
            activeSurface.kind === 'overview' &&
            (entry.item.kind === 'conversation' || entry.item.conv !== undefined)
          ) {
            continue
          }
          markItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)
          surfaceCandidates.push({
            item: entry.item,
            rank: entry.affinityRank as 1 | 2,
            isAsync: false,
            tier: entry.tier,
            score: entry.score,
            orderIdx: seq++,
          })
        }
      }
      for (const entry of sortedPluginEntries) {
        if (entry.affinity === 'none' || isItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)) continue
        markItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)
        surfaceCandidates.push({
          item: entry.item,
          rank: entry.rank as 1 | 2,
          isAsync: true,
          tier: 1,
          score: entry.item.providerScore ?? 0,
          orderIdx: seq++,
        })
      }
      for (const entry of scoredFileEntries) {
        if (entry.affinity === 'none' || isItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)) continue
        markItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)
        surfaceCandidates.push({
          item: entry.item,
          rank: entry.affinityRank as 1 | 2,
          isAsync: true,
          tier: entry.tier,
          score: entry.score,
          orderIdx: seq++,
        })
      }
      for (const entry of dedupMessageEntries) {
        if (entry.affinity !== 'primary' || isItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)) continue
        markItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)
        surfaceCandidates.push({
          item: entry.item,
          rank: 2,
          isAsync: true,
          tier: 1,
          score: 0,
          orderIdx: seq++,
        })
      }

      surfaceCandidates.sort((a, b) => {
        if (b.rank !== a.rank) return b.rank - a.rank
        if (a.isAsync !== b.isAsync) return a.isAsync ? 1 : -1
        if (!a.isAsync && !b.isAsync) {
          if (a.tier !== b.tier) return a.tier - b.tier
          if (b.score !== a.score) return b.score - a.score
        } else if (b.score !== a.score) {
          return b.score - a.score
        }
        return a.orderIdx - b.orderIdx
      })

      if (surfaceCandidates.length > 0) {
        const surfaceSection = buildQuotaSection({
          key: 'surface-context',
          zone: 'sync',
          items: surfaceCandidates.map((c) => c.item),
          quota: ALL_SCOPE_QUOTAS.surfaceContext,
          seenIds: usedIds,
          ...buildSurfaceSectionDecoration(input, true),
        })
        if (surfaceSection !== null) {
          for (const item of surfaceSection.items) {
            const tabKey = dedupTabKeyOf(item)
            if (tabKey !== undefined) usedTabKeys.add(tabKey)
          }
          sections.push(surfaceSection)
        }
      }
    }

    // 3. Matched Open Tabs working-set section (0ms, quota 3)
    pushTrackedQuotaSection(sections, {
      key: 'open-tabs',
      zone: 'sync',
      items: allScoredOpenTabs.map((s) => s.item),
      quota: ALL_SCOPE_QUOTAS.openTabs,
      usedIds,
      usedTabKeys,
      totalCountOverride: allScoredOpenTabs.length,
      viewAllWhenTruncated: 'tabs',
    })

    // 4. Remaining synchronous sections ordered by `activeSurface.sectionOrder`
    const syncSpecs: Record<
      'pages' | 'commands' | 'conversations',
      { items: ReadonlyArray<ScoredItem>; quota: number; totalCount: number }
    > = {
      pages: { items: allScoredPages, quota: ALL_SCOPE_QUOTAS.pages, totalCount: pagesTotal },
      commands: { items: allScoredCommands, quota: ALL_SCOPE_QUOTAS.commands, totalCount: commandsTotal },
      conversations: {
        items: allScoredConversations,
        quota: ALL_SCOPE_QUOTAS.conversations,
        totalCount: conversationsTotal,
      },
    }
    for (const syncKey of syncSectionOrder) {
      const spec = syncSpecs[syncKey]
      pushTrackedQuotaSection(sections, {
        key: syncKey,
        zone: 'sync',
        items: spec.items.map((s) => s.item),
        quota: spec.quota,
        usedIds,
        usedTabKeys,
        totalCountOverride: spec.totalCount,
        viewAllWhenTruncated: syncKey,
      })
    }

    pushTrackedQuotaSection(sections, {
      key: 'closed-tabs',
      zone: 'sync',
      items: allScoredClosedTabs.map((s) => s.item),
      quota: ALL_SCOPE_QUOTAS.closedTabs,
      usedIds,
      usedTabKeys,
      totalCountOverride: allScoredClosedTabs.length,
      viewAllWhenTruncated: 'tabs',
    })

    // 5. Lower asynchronous sections ordered by `activeSurface.sectionOrder`
    const asyncSpecs: Record<
      'resources' | 'files' | 'messages',
      { items: ReadonlyArray<OmniboxItem>; quota: number; viewAllScope: DedicatedOmniboxScope }
    > = {
      resources: { items: sortedPluginItems, quota: ALL_SCOPE_QUOTAS.resources, viewAllScope: 'pages' },
      files: { items: sortedFileItems, quota: ALL_SCOPE_QUOTAS.files, viewAllScope: 'pages' },
      messages: { items: dedupMessages, quota: ALL_SCOPE_QUOTAS.messages, viewAllScope: 'conversations' },
    }
    for (const asyncKey of asyncSectionOrder) {
      const spec = asyncSpecs[asyncKey]
      pushTrackedQuotaSection(sections, {
        key: asyncKey,
        zone: 'async',
        items: spec.items,
        quota: spec.quota,
        usedIds,
        usedTabKeys,
        mutateSeen: false,
        viewAllWhenTruncated: spec.viewAllScope,
      })
    }
  } else {
    hasMoreLocal = appendDedicatedScopeSections(
      sections,
      parsed.effectiveScope,
      {
        activity: allScoredActivity,
        openTabs: allScoredOpenTabs,
        closedTabs: allScoredClosedTabs,
        pages: allScoredPages,
        extraOpenPageTabs,
        commands: allScoredCommands,
        conversations: allScoredConversations,
        asyncPages: dedupAsyncPagePluginItems,
        asyncFiles: sortedFileItems,
        asyncCommands: asyncCommandPluginItems,
        messages: dedupMessages,
      },
      {
        sync: dedicatedSyncLimit,
        async: dedicatedAsyncLimit,
        useSlicedTotalCount: false,
      },
      overviewDirectoryAction,
      activityOverviewAction,
      input.formatActivityMarkAllReadLabel?.(),
    )
  }

  return finalizeView(parsed, effectiveContextOnly, sections, scopeCounts, hasMoreLocal)
}

export function resolveSelectedIndex(
  rows: ReadonlyArray<{ readonly id: string }>,
  selectedId: string | null,
): number {
  if (rows.length === 0) return -1
  if (selectedId !== null) {
    const idx = rows.findIndex((row) => row.id === selectedId)
    if (idx !== -1) return idx
  }
  return 0
}
