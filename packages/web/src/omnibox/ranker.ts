/**
 * Pure Omnibox context-aware ranking, `surface-context` promotion, Context Pill
 * (`contextOnly`) filtering, Top-K sectioning, Sync-Upper / Async-Lower isolation,
 * empty-state curation, and single-entity setting-intent swapping (zero React / DOM deps).
 */
import { isConversationArchived } from '../conversation/archive-model.js'
import type { OmniboxActiveSurfaceSpec } from './domain-module.js'
import { computeFrecencyBonus, indexFrecencyEntries, type FrecencyEntry } from './frecency.js'
import {
  affinityRank,
  computeAffinityBonus,
  computeItemSurfaceAffinity,
  computeOpenTabBonus,
  parseOmniboxQuery,
  scoreOmniboxItem,
  type OmniboxAffinityLevel,
} from './matcher.js'
import type { OmniboxSurfaceContext } from '@helmx/protocol/browser'
import type {
  OmniboxItem,
  OmniboxScope,
  OmniboxScopeCounts,
  OmniboxSection,
  OmniboxSectionOrderKey,
  OmniboxTabGroupBucket,
  ParsedOmniboxQuery,
} from './types.js'

export const ALL_SCOPE_QUOTAS = {
  surfaceContext: 6,
  openTabs: 3,
  pages: 5,
  commands: 4,
  conversations: 4,
  resources: 4,
  messages: 4,
} as const

export const DEDICATED_SCOPE_SYNC_LIMIT = 24
export const DEDICATED_SCOPE_ASYNC_LIMIT = 12
export const CONTEXT_ONLY_SYNC_LIMIT = 24
export const CONTEXT_ONLY_ASYNC_LIMIT = 24
export const EMPTY_STATE_OPEN_TABS_LIMIT = 4
export const EMPTY_STATE_RECENT_PAGES_LIMIT = 3
export const EMPTY_STATE_SURFACE_CONTEXT_LIMIT = 6
export const OMNIBOX_TAB_GROUP_THRESHOLD = 4

const DEFAULT_SYNC_SECTION_ORDER: ReadonlyArray<'pages' | 'commands' | 'conversations'> = [
  'pages',
  'commands',
  'conversations',
]
const DEFAULT_ASYNC_SECTION_ORDER: ReadonlyArray<'resources' | 'messages'> = [
  'resources',
  'messages',
]

export interface BuildOmniboxViewInput {
  query: string
  scope: OmniboxScope
  /** Synchronous 0ms open workspace tabs ordered by MRU (active first). */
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
}

export interface BuildOmniboxViewResult {
  parsed: ParsedOmniboxQuery
  effectiveScope: OmniboxScope
  effectiveContextOnly: boolean
  sections: OmniboxSection[]
  rows: OmniboxItem[]
  scopeCounts: OmniboxScopeCounts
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

function applyIntentSwap(
  item: OmniboxItem,
  options: { inPagesScope: boolean; hasSettingIntent: boolean },
): OmniboxItem {
  const swap = item.settingIntentSwap
  if (swap === undefined) return item
  const shouldSwap = options.hasSettingIntent || (options.inPagesScope && swap.swapInPagesScope === true)
  if (!shouldSwap) return item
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

function deduplicateById(items: ReadonlyArray<OmniboxItem>): OmniboxItem[] {
  const seen = new Set<string>()
  const out: OmniboxItem[] = []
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
  if (item.kind === 'message') return undefined
  return item.workspaceTabKey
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

function markItemUsed(
  item: OmniboxItem,
  usedIds: Set<string>,
  usedTabKeys: Set<string>,
): void {
  usedIds.add(item.id)
  const tabKey = dedupTabKeyOf(item)
  if (tabKey !== undefined) usedTabKeys.add(tabKey)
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
          bucketItems.push({
            ...found,
            subtitle: found.groupedSubtitle,
          })
        }
      }
      if (bucketItems.length > 0) {
        populated.push({ bucket, items: bucketItems })
      }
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
          ? {
              directoryAction: {
                label: bucket.directoryLabel,
                target: bucket.directoryTarget,
              },
            }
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
  return [
    {
      key: 'open-tabs',
      zone: 'sync',
      items: [...openTabItems],
      totalCount: openTabItems.length,
    },
  ]
}

function resolveSyncSectionOrder(
  sectionOrder: ReadonlyArray<OmniboxSectionOrderKey> | undefined,
): Array<'pages' | 'commands' | 'conversations'> {
  if (sectionOrder === undefined || sectionOrder.length === 0) {
    return [...DEFAULT_SYNC_SECTION_ORDER]
  }
  const out: Array<'pages' | 'commands' | 'conversations'> = []
  for (const key of sectionOrder) {
    if ((key === 'pages' || key === 'commands' || key === 'conversations') && !out.includes(key)) {
      out.push(key)
    }
  }
  for (const fallback of DEFAULT_SYNC_SECTION_ORDER) {
    if (!out.includes(fallback)) out.push(fallback)
  }
  return out
}

function resolveAsyncSectionOrder(
  sectionOrder: ReadonlyArray<OmniboxSectionOrderKey> | undefined,
): Array<'resources' | 'messages'> {
  if (sectionOrder === undefined || sectionOrder.length === 0) {
    return [...DEFAULT_ASYNC_SECTION_ORDER]
  }
  const out: Array<'resources' | 'messages'> = []
  for (const key of sectionOrder) {
    if ((key === 'resources' || key === 'messages') && !out.includes(key)) {
      out.push(key)
    }
  }
  for (const fallback of DEFAULT_ASYNC_SECTION_ORDER) {
    if (!out.includes(fallback)) out.push(fallback)
  }
  return out
}

function sortPluginHitsByAffinityAndScore(
  items: ReadonlyArray<OmniboxItem>,
  activeSurface: OmniboxSurfaceContext | undefined,
): Array<{ item: OmniboxItem; affinity: OmniboxAffinityLevel; rank: 0 | 1 | 2 }> {
  return deduplicateById(items)
    .map((item, idx) => {
      const affinity = computeItemSurfaceAffinity(item, activeSurface)
      return {
        item,
        idx,
        affinity,
        rank: affinityRank(affinity),
        score: item.providerScore ?? 0,
      }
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
  const canFilter =
    includeFilterButton && input.activeSurfaceSpec?.filterable !== false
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

function buildEmptyStateView(
  input: BuildOmniboxViewInput,
  parsed: ParsedOmniboxQuery,
  activeSurface: OmniboxSurfaceContext | undefined,
  effectiveContextOnly: boolean,
  frecencyEntries: ReadonlyArray<FrecencyEntry>,
): BuildOmniboxViewResult {
  const openTabItems = deduplicateById(input.openTabItems ?? [])
  const closedTabItems = deduplicateById(input.closedTabItems ?? [])
  const sortedSuggestEntries = sortPluginHitsByAffinityAndScore(
    input.asyncSuggestItems ?? [],
    activeSurface,
  )
  const suggestItems = sortedSuggestEntries.map((entry) => entry.item)

  if (effectiveContextOnly && activeSurface !== undefined) {
    const surfaceOpenTabs = openTabItems.filter(
      (item) => computeItemSurfaceAffinity(item, activeSurface) !== 'none',
    )
    const surfaceClosedTabs = closedTabItems.filter(
      (item) => computeItemSurfaceAffinity(item, activeSurface) !== 'none',
    )
    const surfaceContextCmds = deduplicateById(
      input.contextItems.filter((item) => computeItemSurfaceAffinity(item, activeSurface) !== 'none'),
    )
    const matchedSuggest = sortedSuggestEntries
      .filter((entry) => entry.affinity !== 'none')
      .map((entry) => entry.item)
    const curatedEmpty = (input.activeSurfaceSpec?.emptyStateItems ?? []).filter(
      (item) => computeItemSurfaceAffinity(item, activeSurface) !== 'none',
    )
    const surfacePages = input.pageItems.filter(
      (item) => computeItemSurfaceAffinity(item, activeSurface) !== 'none',
    )
    const surfaceCommands = input.commandItems.filter(
      (item) => computeItemSurfaceAffinity(item, activeSurface) !== 'none',
    )
    const surfaceConversations = input.conversationItems.filter(
      (item) => computeItemSurfaceAffinity(item, activeSurface) !== 'none',
    )

    const usedCmdIds = new Set(surfaceContextCmds.map((item) => item.id))
    const usedSurfaceTabKeys = new Set<string>()
    const allSurfaceContextual: OmniboxItem[] = []
    for (const item of deduplicateById([
      ...surfaceOpenTabs.filter((tab) => tab.workspaceTabActive !== true),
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
      Math.max(0, CONTEXT_ONLY_SYNC_LIMIT - surfaceContextCmds.length),
    )

    const scopeCounts: OmniboxScopeCounts = {
      all: surfaceContextCmds.length + allContextualSlice.length,
      tabs: surfaceOpenTabs.length,
      pages: pagesPool.length,
      commands: commandsPool.length,
      conversations: conversationsPool.length,
    }

    const sections: OmniboxSection[] = []
    if (parsed.effectiveScope === 'all') {
      if (surfaceContextCmds.length > 0) {
        sections.push({
          key: 'context',
          zone: 'sync',
          items: surfaceContextCmds,
          totalCount: surfaceContextCmds.length,
        })
      }
      if (allContextualSlice.length > 0) {
        sections.push({
          key: 'surface-context',
          zone: 'sync',
          items: allContextualSlice,
          totalCount: allContextualSlice.length,
          ...buildSurfaceSectionDecoration(input, false),
        })
      }
    } else if (parsed.effectiveScope === 'tabs') {
      sections.push(...buildGroupedOpenTabSections(surfaceOpenTabs, input.tabGroups))
      if (surfaceClosedTabs.length > 0) {
        sections.push({
          key: 'closed-tabs',
          zone: 'sync',
          items: surfaceClosedTabs,
          totalCount: surfaceClosedTabs.length,
        })
      }
    } else if (parsed.effectiveScope === 'pages') {
      const pagesSwapOpts = { inPagesScope: true, hasSettingIntent: false }
      const visible = pagesPool
        .map((item) => applyIntentSwap(item, pagesSwapOpts))
        .slice(0, CONTEXT_ONLY_SYNC_LIMIT)
      if (visible.length > 0) {
        sections.push({
          key: 'pages',
          zone: 'sync',
          items: visible,
          totalCount: visible.length,
        })
      }
    } else if (parsed.effectiveScope === 'commands') {
      const visible = commandsPool.slice(0, CONTEXT_ONLY_SYNC_LIMIT)
      if (visible.length > 0) {
        sections.push({
          key: 'commands',
          zone: 'sync',
          items: visible,
          totalCount: visible.length,
        })
      }
    } else {
      const visible = conversationsPool.slice(0, CONTEXT_ONLY_SYNC_LIMIT)
      if (visible.length > 0) {
        sections.push({
          key: 'conversations',
          zone: 'sync',
          items: visible,
          totalCount: visible.length,
        })
      }
    }

    return {
      parsed,
      effectiveScope: parsed.effectiveScope,
      effectiveContextOnly,
      sections,
      rows: sections.flatMap((s) => s.items),
      scopeCounts,
    }
  }

  const pageById = new Map<string, OmniboxItem>()
  for (const item of input.pageItems) pageById.set(item.id, item)

  // Recently visited pages/settings from bounded frecency history (newest first)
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

  // Deduplicate empty-state `all` sections in priority order:
  // open-tabs (background MRU bounce, capped at 4) -> context -> surface-context -> recent -> quick
  const usedEmptyAllIds = new Set<string>()
  const usedEmptyAllTabKeys = new Set<string>()

  const backgroundOpenTabs = openTabItems.filter((item) => item.workspaceTabActive !== true)
  const visibleEmptyOpenTabs = backgroundOpenTabs.slice(0, EMPTY_STATE_OPEN_TABS_LIMIT)
  for (const item of visibleEmptyOpenTabs) markItemUsed(item, usedEmptyAllIds, usedEmptyAllTabKeys)

  const contextDedup = deduplicateById(input.contextItems).filter(
    (item) => !isItemUsed(item, usedEmptyAllIds, usedEmptyAllTabKeys),
  )
  for (const item of contextDedup) markItemUsed(item, usedEmptyAllIds, usedEmptyAllTabKeys)

  const surfaceContextItems =
    activeSurface !== undefined
      ? deduplicateById([
          ...suggestItems,
          ...(input.activeSurfaceSpec?.emptyStateItems ?? []),
        ])
          .filter((item) => !isItemUsed(item, usedEmptyAllIds, usedEmptyAllTabKeys))
          .slice(0, EMPTY_STATE_SURFACE_CONTEXT_LIMIT)
      : []
  for (const item of surfaceContextItems) markItemUsed(item, usedEmptyAllIds, usedEmptyAllTabKeys)

  const recentCombined = deduplicateById([...input.recentConversationItems, ...recentPageItems]).filter(
    (item) => !isItemUsed(item, usedEmptyAllIds, usedEmptyAllTabKeys),
  )
  for (const item of recentCombined) markItemUsed(item, usedEmptyAllIds, usedEmptyAllTabKeys)

  const quickCombined = deduplicateById([...emptyQuickPages, ...emptyQuickCommands]).filter(
    (item) => !isItemUsed(item, usedEmptyAllIds, usedEmptyAllTabKeys),
  )

  const scopeCounts: OmniboxScopeCounts = {
    all:
      visibleEmptyOpenTabs.length +
      contextDedup.length +
      surfaceContextItems.length +
      recentCombined.length +
      quickCombined.length,
    tabs: openTabItems.length,
    pages: input.pageItems.length,
    commands: allCommandItems.length,
    conversations: input.conversationItems.length,
  }

  const sections: OmniboxSection[] = []

  if (parsed.effectiveScope === 'all') {
    if (visibleEmptyOpenTabs.length > 0) {
      sections.push({
        key: 'open-tabs',
        zone: 'sync',
        items: visibleEmptyOpenTabs,
        totalCount: openTabItems.length,
        ...(openTabItems.length > visibleEmptyOpenTabs.length
          ? { viewAllScope: 'tabs' as const }
          : {}),
      })
    }
    if (contextDedup.length > 0) {
      sections.push({
        key: 'context',
        zone: 'sync',
        items: contextDedup,
        totalCount: contextDedup.length,
      })
    }
    if (surfaceContextItems.length > 0) {
      sections.push({
        key: 'surface-context',
        zone: 'sync',
        items: surfaceContextItems,
        totalCount: surfaceContextItems.length,
        ...buildSurfaceSectionDecoration(input, true),
      })
    }
    if (recentCombined.length > 0) {
      sections.push({
        key: 'recent',
        zone: 'sync',
        items: recentCombined,
        totalCount: recentCombined.length,
      })
    }
    if (quickCombined.length > 0) {
      sections.push({
        key: 'quick',
        zone: 'sync',
        items: quickCombined,
        totalCount: quickCombined.length,
      })
    }
  } else if (parsed.effectiveScope === 'tabs') {
    sections.push(...buildGroupedOpenTabSections(openTabItems, input.tabGroups))
    if (closedTabItems.length > 0) {
      sections.push({
        key: 'closed-tabs',
        zone: 'sync',
        items: closedTabItems,
        totalCount: closedTabItems.length,
      })
    }
  } else if (parsed.effectiveScope === 'pages') {
    const pagesSwapOpts = { inPagesScope: true, hasSettingIntent: false }
    const swappedPages = input.pageItems.map((item) => applyIntentSwap(item, pagesSwapOpts))
    const prioritized = deduplicateById([
      ...recentPageItems.map((item) => applyIntentSwap(item, pagesSwapOpts)),
      ...swappedPages.filter((item) => item.emptyStateVisible === true),
      ...swappedPages,
    ]).slice(0, DEDICATED_SCOPE_SYNC_LIMIT)
    if (prioritized.length > 0) {
      sections.push({
        key: 'pages',
        zone: 'sync',
        items: prioritized,
        totalCount: input.pageItems.length,
      })
    }
  } else if (parsed.effectiveScope === 'commands') {
    const list = allCommandItems.slice(0, DEDICATED_SCOPE_SYNC_LIMIT)
    if (list.length > 0) {
      sections.push({
        key: 'commands',
        zone: 'sync',
        items: list,
        totalCount: allCommandItems.length,
      })
    }
  } else {
    // 'conversations' (including bare `#` prefix)
    const convBrowse = deduplicateById([
      ...input.recentConversationItems,
      ...input.conversationItems,
    ]).slice(0, DEDICATED_SCOPE_SYNC_LIMIT)
    if (convBrowse.length > 0) {
      sections.push({
        key: 'conversations',
        zone: 'sync',
        items: convBrowse,
        totalCount: input.conversationItems.length,
      })
    }
  }

  return {
    parsed,
    effectiveScope: parsed.effectiveScope,
    effectiveContextOnly,
    sections,
    rows: sections.flatMap((s) => s.items),
    scopeCounts,
  }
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
      const bonus = computeFrecencyBonus(frecencyById.get(item.id), nowMs)
      const affBonus = computeAffinityBonus(affinity)
      const tabBonus = computeOpenTabBonus(item.workspaceTabMruRank)
      const match = scoreOmniboxItem(item, parsed, bonus, affBonus, tabBonus)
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
        },
        score: match.score,
        tier: match.tier,
        isExactTopHit: match.isExactTopHit,
        affinity,
        affinityRank: affinityRank(affinity),
        originalIdx,
      })
    })
    scored.sort(compareScoredSync)
    return scored
  }

  const allScoredOpenTabs = scoreList(openTabItems, null)
  const allScoredClosedTabs = scoreList(closedTabItems, null)
  const allScoredPages = scoreList(input.pageItems, pageSwapOpts)
  const allCommands = deduplicateById([...input.contextItems, ...input.commandItems])
  const allScoredCommands = scoreList(allCommands, null)
  const allScoredConversations = scoreList(input.conversationItems, null)

  // Non-canonical open multi-doc plugin tabs (e.g. open Note docs) are not in `pageItems`,
  // so surface them in `pages` scope at 0ms and deduplicate matching async plugin hits.
  const canonicalPageTabKeys = new Set(
    allScoredPages
      .map((entry) => entry.item.workspaceTabKey)
      .filter((k): k is string => k !== undefined),
  )
  const canonicalConvTabKeys = new Set(
    allScoredConversations
      .map((entry) => entry.item.workspaceTabKey)
      .filter((k): k is string => k !== undefined),
  )
  const extraOpenPageTabs = allScoredOpenTabs.filter((entry) => {
    const key = entry.item.workspaceTabKey
    return (
      key !== undefined &&
      key.startsWith('screen:') &&
      !canonicalPageTabKeys.has(key)
    )
  })
  const extraOpenPageTabKeys = new Set(
    extraOpenPageTabs
      .map((entry) => entry.item.workspaceTabKey)
      .filter((k): k is string => k !== undefined),
  )
  const extraNonCanonicalOpenTabCount = allScoredOpenTabs.filter((entry) => {
    const key = entry.item.workspaceTabKey
    return (
      key === undefined ||
      (!canonicalPageTabKeys.has(key) &&
        !canonicalConvTabKeys.has(key) &&
        !extraOpenPageTabKeys.has(key))
    )
  }).length

  const sortedPluginEntries = sortPluginHitsByAffinityAndScore(input.asyncPluginItems, activeSurface)

  // Deduplicate async FTS message hits against local conversation matches.
  // Under strict `#<id>` pin queries, drop unrelated conversations so `#42` never leaks messages from `#99`.
  const matchedLocalConvIds = new Set(
    allScoredConversations
      .map((entry) => entry.item.conv?.id)
      .filter((id): id is number => id !== undefined),
  )
  const dedupMessageEntries: Array<{ item: OmniboxItem; affinity: OmniboxAffinityLevel; rank: 0 | 1 | 2; idx: number }> = []
  const seenMessageIds = new Set<string>()
  input.asyncMessageItems.forEach((item, idx) => {
    if (seenMessageIds.has(item.id)) return
    if (parsed.exactConversationId !== null) {
      if (
        item.intent.type !== 'navigate' ||
        item.intent.target.kind !== 'conversation' ||
        item.intent.target.conversationId !== parsed.exactConversationId
      ) {
        return
      }
    }
    if (
      item.intent.type === 'navigate' &&
      item.intent.target.kind === 'conversation' &&
      !item.intent.highlightEntryId &&
      matchedLocalConvIds.has(item.intent.target.conversationId)
    ) {
      return
    }
    seenMessageIds.add(item.id)
    const affinity = computeItemSurfaceAffinity(item, activeSurface)
    dedupMessageEntries.push({
      item,
      affinity,
      rank: affinityRank(affinity),
      idx,
    })
  })
  // Current-conversation (`primary`) messages always lead other FTS hits, preserving FTS rank inside each group.
  dedupMessageEntries.sort((a, b) => {
    const aPrimary = a.affinity === 'primary' ? 1 : 0
    const bPrimary = b.affinity === 'primary' ? 1 : 0
    if (bPrimary !== aPrimary) return bPrimary - aPrimary
    return a.idx - b.idx
  })

  const syncSectionOrder = resolveSyncSectionOrder(input.activeSurfaceSpec?.sectionOrder)
  const asyncSectionOrder = resolveAsyncSectionOrder(input.activeSurfaceSpec?.sectionOrder)

  // Context Pill (`contextOnly`) mode: strictly active-surface items, up to 24 sync + 24 async, NO fake total count.
  if (effectiveContextOnly && activeSurface !== undefined) {
    const filteredOpenTabs = allScoredOpenTabs.filter((entry) => entry.affinity !== 'none')
    const filteredClosedTabs = allScoredClosedTabs.filter((entry) => entry.affinity !== 'none')
    const filteredPages = allScoredPages.filter((entry) => entry.affinity !== 'none')
    const filteredExtraOpenPageTabs = extraOpenPageTabs.filter((entry) => entry.affinity !== 'none')
    const filteredCommands = allScoredCommands.filter((entry) => entry.affinity !== 'none')
    const filteredConversations = allScoredConversations.filter((entry) => entry.affinity !== 'none')
    const filteredPlugins = sortedPluginEntries
      .filter((entry) => entry.affinity !== 'none')
      .map((entry) => entry.item)
    const filteredMessages = dedupMessageEntries
      .filter((entry) => entry.affinity !== 'none')
      .map((entry) => entry.item)

    const filteredExtraPageKeys = new Set(
      filteredExtraOpenPageTabs
        .map((e) => e.item.workspaceTabKey)
        .filter((k): k is string => k !== undefined),
    )
    const filteredAsyncPages = filteredPlugins.filter(
      (item) =>
        item.scope === 'pages' &&
        (item.workspaceTabKey === undefined || !filteredExtraPageKeys.has(item.workspaceTabKey)),
    )
    const filteredAsyncCommands = filteredPlugins.filter((item) => item.scope === 'commands')

    const pagesTotal =
      filteredPages.length + filteredExtraOpenPageTabs.length + filteredAsyncPages.length
    const commandsTotal = filteredCommands.length + filteredAsyncCommands.length
    const conversationsTotal = filteredConversations.length + filteredMessages.length
    const tabsTotal = filteredOpenTabs.length + filteredClosedTabs.length
    const scopeCounts: OmniboxScopeCounts = {
      all: pagesTotal + commandsTotal + conversationsTotal,
      tabs: tabsTotal,
      pages: pagesTotal,
      commands: commandsTotal,
      conversations: conversationsTotal,
    }

    const sections: OmniboxSection[] = []

    if (parsed.effectiveScope === 'all') {
      const exactCandidates: Array<{
        source: 'tabs' | 'pages' | 'commands' | 'conversations'
        entry: ScoredItem
      }> = []
      if (filteredConversations[0]?.isExactTopHit) {
        exactCandidates.push({ source: 'conversations', entry: filteredConversations[0] })
      }
      if (filteredCommands[0]?.isExactTopHit) {
        exactCandidates.push({ source: 'commands', entry: filteredCommands[0] })
      }
      if (filteredPages[0]?.isExactTopHit) {
        exactCandidates.push({ source: 'pages', entry: filteredPages[0] })
      }
      if (filteredOpenTabs[0]?.isExactTopHit) {
        exactCandidates.push({ source: 'tabs', entry: filteredOpenTabs[0] })
      }

      const usedIds = new Set<string>()
      const usedTabKeys = new Set<string>()
      if (exactCandidates.length > 0) {
        exactCandidates.sort((a, b) => {
          if (parsed.exactConversationId !== null || parsed.numericId !== null) {
            if (a.source === 'conversations' && b.source !== 'conversations') return -1
            if (b.source === 'conversations' && a.source !== 'conversations') return 1
          }
          if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score
          return b.entry.affinityRank - a.entry.affinityRank
        })
        const winner = exactCandidates[0]!.entry.item
        markItemUsed(winner, usedIds, usedTabKeys)
        sections.push({
          key: 'top-hit',
          zone: 'top',
          items: [{ ...winner, group: 'top-hit' }],
          totalCount: 1,
        })
      }

      const combinedSync: ScoredItem[] = []
      for (const list of [filteredOpenTabs, filteredPages, filteredCommands, filteredConversations]) {
        for (const entry of list) {
          if (isItemUsed(entry.item, usedIds, usedTabKeys)) continue
          markItemUsed(entry.item, usedIds, usedTabKeys)
          combinedSync.push(entry)
        }
      }
      combinedSync.sort(compareScoredSync)
      const visibleSync = combinedSync.slice(0, CONTEXT_ONLY_SYNC_LIMIT).map((entry) => entry.item)
      if (visibleSync.length > 0) {
        sections.push({
          key: 'surface-context',
          zone: 'sync',
          items: visibleSync,
          totalCount: visibleSync.length,
          ...buildSurfaceSectionDecoration(input, false),
        })
      }

      for (const asyncKey of asyncSectionOrder) {
        if (asyncKey === 'resources') {
          const visible = filteredPlugins
            .filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
            .slice(0, CONTEXT_ONLY_ASYNC_LIMIT)
          if (visible.length > 0) {
            sections.push({
              key: 'resources',
              zone: 'async',
              items: visible,
              totalCount: visible.length,
            })
          }
        } else {
          const visible = filteredMessages
            .filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
            .slice(0, CONTEXT_ONLY_ASYNC_LIMIT)
          if (visible.length > 0) {
            sections.push({
              key: 'messages',
              zone: 'async',
              items: visible,
              totalCount: visible.length,
            })
          }
        }
      }
    } else if (parsed.effectiveScope === 'tabs') {
      const openList = filteredOpenTabs.slice(0, CONTEXT_ONLY_SYNC_LIMIT).map((s) => s.item)
      if (openList.length > 0) {
        sections.push({ key: 'open-tabs', zone: 'sync', items: openList, totalCount: openList.length })
      }
      const closedList = filteredClosedTabs.slice(0, CONTEXT_ONLY_SYNC_LIMIT).map((s) => s.item)
      if (closedList.length > 0) {
        sections.push({ key: 'closed-tabs', zone: 'sync', items: closedList, totalCount: closedList.length })
      }
    } else if (parsed.effectiveScope === 'pages') {
      const combinedPages = [...filteredExtraOpenPageTabs, ...filteredPages]
        .sort(compareScoredSync)
        .slice(0, CONTEXT_ONLY_SYNC_LIMIT)
        .map((s) => s.item)
      if (combinedPages.length > 0) {
        sections.push({ key: 'pages', zone: 'sync', items: combinedPages, totalCount: combinedPages.length })
      }
      const asyncList = filteredAsyncPages.slice(0, CONTEXT_ONLY_ASYNC_LIMIT)
      if (asyncList.length > 0) {
        sections.push({ key: 'resources', zone: 'async', items: asyncList, totalCount: asyncList.length })
      }
    } else if (parsed.effectiveScope === 'commands') {
      const syncList = filteredCommands.slice(0, CONTEXT_ONLY_SYNC_LIMIT).map((s) => s.item)
      if (syncList.length > 0) {
        sections.push({ key: 'commands', zone: 'sync', items: syncList, totalCount: syncList.length })
      }
      const asyncList = filteredAsyncCommands.slice(0, CONTEXT_ONLY_ASYNC_LIMIT)
      if (asyncList.length > 0) {
        sections.push({ key: 'resources', zone: 'async', items: asyncList, totalCount: asyncList.length })
      }
    } else {
      const syncList = filteredConversations.slice(0, CONTEXT_ONLY_SYNC_LIMIT).map((s) => s.item)
      if (syncList.length > 0) {
        sections.push({ key: 'conversations', zone: 'sync', items: syncList, totalCount: syncList.length })
      }
      const asyncList = filteredMessages.slice(0, CONTEXT_ONLY_ASYNC_LIMIT)
      if (asyncList.length > 0) {
        sections.push({ key: 'messages', zone: 'async', items: asyncList, totalCount: asyncList.length })
      }
    }

    return {
      parsed,
      effectiveScope: parsed.effectiveScope,
      effectiveContextOnly,
      sections,
      rows: sections.flatMap((s) => s.items),
      scopeCounts,
    }
  }

  // Normal mode (`effectiveContextOnly === false`)
  const sortedPluginItems = sortedPluginEntries.map((entry) => entry.item)
  const dedupAsyncPagePluginItems = sortedPluginItems.filter(
    (item) =>
      item.scope === 'pages' &&
      (item.workspaceTabKey === undefined || !extraOpenPageTabKeys.has(item.workspaceTabKey)),
  )
  const asyncCommandPluginItems = sortedPluginItems.filter((item) => item.scope === 'commands')
  const dedupMessages = dedupMessageEntries.map((entry) => entry.item)

  const pagesTotal =
    allScoredPages.length + extraOpenPageTabs.length + dedupAsyncPagePluginItems.length
  const commandsTotal = allScoredCommands.length + asyncCommandPluginItems.length
  const conversationsTotal = allScoredConversations.length + dedupMessages.length
  const tabsTotal = allScoredOpenTabs.length + allScoredClosedTabs.length
  const scopeCounts: OmniboxScopeCounts = {
    all: pagesTotal + commandsTotal + conversationsTotal + extraNonCanonicalOpenTabCount,
    tabs: tabsTotal,
    pages: pagesTotal,
    commands: commandsTotal,
    conversations: conversationsTotal,
  }

  const sections: OmniboxSection[] = []

  if (parsed.effectiveScope === 'all') {
    // 1. Optional Top Hit (0-1, ONLY on synchronous Tier 0 exact match — NEVER stolen by async!)
    const exactCandidates: Array<{
      source: 'tabs' | 'pages' | 'commands' | 'conversations'
      entry: ScoredItem
    }> = []
    const topConv = allScoredConversations[0]
    if (topConv?.isExactTopHit) exactCandidates.push({ source: 'conversations', entry: topConv })
    const topCmd = allScoredCommands[0]
    if (topCmd?.isExactTopHit) exactCandidates.push({ source: 'commands', entry: topCmd })
    const topPage = allScoredPages[0]
    if (topPage?.isExactTopHit) exactCandidates.push({ source: 'pages', entry: topPage })
    const topTab = allScoredOpenTabs[0]
    if (topTab?.isExactTopHit) exactCandidates.push({ source: 'tabs', entry: topTab })

    const usedIds = new Set<string>()
    const usedTabKeys = new Set<string>()
    if (exactCandidates.length > 0) {
      exactCandidates.sort((a, b) => {
        if (parsed.exactConversationId !== null || parsed.numericId !== null) {
          if (a.source === 'conversations' && b.source !== 'conversations') return -1
          if (b.source === 'conversations' && a.source !== 'conversations') return 1
        }
        if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score
        return b.entry.affinityRank - a.entry.affinityRank
      })
      const winner = exactCandidates[0]!.entry.item
      markItemUsed(winner, usedIds, usedTabKeys)
      sections.push({
        key: 'top-hit',
        zone: 'top',
        items: [{ ...winner, group: 'top-hit' }],
        totalCount: 1,
      })
    }

    // 2. Prominent `surface-context` section (right after optional `top-hit`, quota 6, deduplicated from lower sections)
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
          // On `overview`, keep broad conversation hits in the dedicated `conversations` / `open-tabs` sections
          // so overview bucket pages shine in `surface-context`.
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
        if (entry.affinity === 'none' || isItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)) {
          continue
        }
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

      for (const entry of dedupMessageEntries) {
        if (entry.affinity !== 'primary' || isItemUsed(entry.item, seenSurfaceIds, seenSurfaceTabKeys)) {
          continue
        }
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
        const visible = surfaceCandidates
          .slice(0, ALL_SCOPE_QUOTAS.surfaceContext)
          .map((c) => c.item)
        for (const item of visible) markItemUsed(item, usedIds, usedTabKeys)
        sections.push({
          key: 'surface-context',
          zone: 'sync',
          items: visible,
          totalCount: surfaceCandidates.length,
          ...buildSurfaceSectionDecoration(input, true),
        })
      }
    }

    // 3. Matched Open Tabs working-set section (0ms, quota 3, deduplicated from lower sections)
    if (allScoredOpenTabs.length > 0) {
      const remainingOpenTabs = allScoredOpenTabs
        .map((s) => s.item)
        .filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
      if (remainingOpenTabs.length > 0) {
        const visible = remainingOpenTabs.slice(0, ALL_SCOPE_QUOTAS.openTabs)
        for (const item of visible) markItemUsed(item, usedIds, usedTabKeys)
        sections.push({
          key: 'open-tabs',
          zone: 'sync',
          items: visible,
          totalCount: allScoredOpenTabs.length,
          ...(remainingOpenTabs.length > visible.length ? { viewAllScope: 'tabs' as const } : {}),
        })
      }
    }

    // 4. Remaining synchronous sections ordered by `activeSurface.sectionOrder`
    for (const syncKey of syncSectionOrder) {
      if (syncKey === 'pages') {
        const remaining = allScoredPages
          .map((s) => s.item)
          .filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
        if (remaining.length > 0) {
          const visible = remaining.slice(0, ALL_SCOPE_QUOTAS.pages)
          for (const item of visible) markItemUsed(item, usedIds, usedTabKeys)
          sections.push({
            key: 'pages',
            zone: 'sync',
            items: visible,
            totalCount: pagesTotal,
            ...(remaining.length > visible.length ? { viewAllScope: 'pages' as const } : {}),
          })
        }
      } else if (syncKey === 'commands') {
        const remaining = allScoredCommands
          .map((s) => s.item)
          .filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
        if (remaining.length > 0) {
          const visible = remaining.slice(0, ALL_SCOPE_QUOTAS.commands)
          for (const item of visible) markItemUsed(item, usedIds, usedTabKeys)
          sections.push({
            key: 'commands',
            zone: 'sync',
            items: visible,
            totalCount: commandsTotal,
            ...(remaining.length > visible.length ? { viewAllScope: 'commands' as const } : {}),
          })
        }
      } else {
        const remaining = allScoredConversations
          .map((s) => s.item)
          .filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
        if (remaining.length > 0) {
          const visible = remaining.slice(0, ALL_SCOPE_QUOTAS.conversations)
          for (const item of visible) markItemUsed(item, usedIds, usedTabKeys)
          sections.push({
            key: 'conversations',
            zone: 'sync',
            items: visible,
            totalCount: conversationsTotal,
            ...(remaining.length > visible.length ? { viewAllScope: 'conversations' as const } : {}),
          })
        }
      }
    }

    // 5. Lower asynchronous sections ordered by `activeSurface.sectionOrder` (deduplicated from upper sections)
    for (const asyncKey of asyncSectionOrder) {
      if (asyncKey === 'resources') {
        const remaining = sortedPluginItems.filter(
          (item) => !isItemUsed(item, usedIds, usedTabKeys),
        )
        if (remaining.length > 0) {
          const visible = remaining.slice(0, ALL_SCOPE_QUOTAS.resources)
          sections.push({
            key: 'resources',
            zone: 'async',
            items: visible,
            totalCount: remaining.length,
            ...(remaining.length > visible.length ? { viewAllScope: 'pages' as const } : {}),
          })
        }
      } else {
        const remaining = dedupMessages.filter((item) => !isItemUsed(item, usedIds, usedTabKeys))
        if (remaining.length > 0) {
          const visible = remaining.slice(0, ALL_SCOPE_QUOTAS.messages)
          sections.push({
            key: 'messages',
            zone: 'async',
            items: visible,
            totalCount: remaining.length,
            ...(remaining.length > visible.length ? { viewAllScope: 'conversations' as const } : {}),
          })
        }
      }
    }
  } else if (parsed.effectiveScope === 'tabs') {
    const openList = allScoredOpenTabs.slice(0, DEDICATED_SCOPE_SYNC_LIMIT).map((s) => s.item)
    if (openList.length > 0) {
      sections.push({
        key: 'open-tabs',
        zone: 'sync',
        items: openList,
        totalCount: allScoredOpenTabs.length,
      })
    }
    const closedList = allScoredClosedTabs.slice(0, DEDICATED_SCOPE_SYNC_LIMIT).map((s) => s.item)
    if (closedList.length > 0) {
      sections.push({
        key: 'closed-tabs',
        zone: 'sync',
        items: closedList,
        totalCount: allScoredClosedTabs.length,
      })
    }
  } else if (parsed.effectiveScope === 'pages') {
    const combinedPages = [...extraOpenPageTabs, ...allScoredPages]
      .sort(compareScoredSync)
      .slice(0, DEDICATED_SCOPE_SYNC_LIMIT)
      .map((s) => s.item)
    if (combinedPages.length > 0) {
      sections.push({
        key: 'pages',
        zone: 'sync',
        items: combinedPages,
        totalCount: allScoredPages.length + extraOpenPageTabs.length,
      })
    }
    const asyncList = dedupAsyncPagePluginItems.slice(0, DEDICATED_SCOPE_ASYNC_LIMIT)
    if (asyncList.length > 0) {
      sections.push({
        key: 'resources',
        zone: 'async',
        items: asyncList,
        totalCount: dedupAsyncPagePluginItems.length,
      })
    }
  } else if (parsed.effectiveScope === 'commands') {
    const syncList = allScoredCommands.slice(0, DEDICATED_SCOPE_SYNC_LIMIT).map((s) => s.item)
    if (syncList.length > 0) {
      sections.push({
        key: 'commands',
        zone: 'sync',
        items: syncList,
        totalCount: allScoredCommands.length,
      })
    }
    const asyncList = asyncCommandPluginItems.slice(0, DEDICATED_SCOPE_ASYNC_LIMIT)
    if (asyncList.length > 0) {
      sections.push({
        key: 'resources',
        zone: 'async',
        items: asyncList,
        totalCount: asyncCommandPluginItems.length,
      })
    }
  } else {
    // 'conversations'
    const syncList = allScoredConversations.slice(0, DEDICATED_SCOPE_SYNC_LIMIT).map((s) => s.item)
    if (syncList.length > 0) {
      sections.push({
        key: 'conversations',
        zone: 'sync',
        items: syncList,
        totalCount: allScoredConversations.length,
      })
    }
    const asyncList = dedupMessages.slice(0, DEDICATED_SCOPE_ASYNC_LIMIT)
    if (asyncList.length > 0) {
      sections.push({
        key: 'messages',
        zone: 'async',
        items: asyncList,
        totalCount: dedupMessages.length,
      })
    }
  }

  return {
    parsed,
    effectiveScope: parsed.effectiveScope,
    effectiveContextOnly,
    sections,
    rows: sections.flatMap((s) => s.items),
    scopeCounts,
  }
}

export function resolveSelectedIndex(rows: ReadonlyArray<OmniboxItem>, selectedId: string | null): number {
  if (rows.length === 0) return -1
  if (selectedId !== null) {
    const idx = rows.findIndex((row) => row.id === selectedId)
    if (idx !== -1) return idx
  }
  return 0
}
