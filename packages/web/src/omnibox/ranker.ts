import { splitSearchTerms, type OmniboxSurfaceContext } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { OmniboxActiveSurfaceSpec } from './domain-module.js'
import { computeFrecencyBonus, indexFrecencyEntries, type FrecencyEntry } from './frecency.js'
import { resolveOmniboxItemDismissAction } from './item-helpers.js'
import {
  affinityRank, computeAffinityBonus, computeItemSurfaceAffinity, computeOpenTabBonus,
  parseOmniboxQuery, scoreOmniboxItem, type OmniboxAffinityLevel,
} from './matcher.js'
import type {
  DedicatedOmniboxScope, OmniboxItem, OmniboxScope, OmniboxScopeCounts,
  OmniboxSection, OmniboxSectionOrderKey, OmniboxTabGroupBucket, ParsedOmniboxQuery,
} from './types.js'
import type { OmniboxWorkspaceFileItem } from './workspace-files.js'

export const ALL_SCOPE_QUOTAS = {
  surfaceContext: 6, openTabs: 3, closedTabs: 2, pages: 5, commands: 4, conversations: 4, resources: 4, files: 5, messages: 4,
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

const DEFAULT_SYNC_ORDER: ReadonlyArray<'pages' | 'commands' | 'conversations'> = ['pages', 'commands', 'conversations']
const DEFAULT_ASYNC_ORDER: ReadonlyArray<'resources' | 'files' | 'messages'> = ['resources', 'files', 'messages']
const ACTIVITY_GROUPS: ReadonlyArray<'activity-needs' | 'activity-done' | 'activity-running'> = ['activity-needs', 'activity-done', 'activity-running']

export interface BuildOmniboxViewInput {
  query: string
  scope: OmniboxScope
  activityItems?: ReadonlyArray<OmniboxItem>
  openTabItems?: ReadonlyArray<OmniboxItem>
  closedTabItems?: ReadonlyArray<OmniboxItem>
  tabGroups?: ReadonlyArray<OmniboxTabGroupBucket>
  contextItems: ReadonlyArray<OmniboxItem>
  recentConversationItems: ReadonlyArray<OmniboxItem>
  pageItems: ReadonlyArray<OmniboxItem>
  commandItems: ReadonlyArray<OmniboxItem>
  conversationItems: ReadonlyArray<OmniboxItem>
  asyncPluginItems: ReadonlyArray<OmniboxItem>
  asyncFileItems?: ReadonlyArray<OmniboxWorkspaceFileItem>
  asyncMessageItems: ReadonlyArray<OmniboxItem>
  asyncSuggestItems?: ReadonlyArray<OmniboxItem>
  activeSurface?: OmniboxSurfaceContext
  activeSurfaceSpec?: OmniboxActiveSurfaceSpec
  contextOnly?: boolean
  expanded?: boolean
  frecencyEntries?: ReadonlyArray<FrecencyEntry>
  nowMs?: number
  formatMatchedModelSubtitle?: (modelName: string, currentSubtitle?: string) => string
  formatSurfaceSectionTitle?: (label: string) => string
  formatFilterToSurfaceLabel?: (label: string) => string
  formatOverviewFilterLabel?: () => string
  formatActivityOverviewLabel?: () => string
  formatActivityMarkAllReadLabel?: () => string
}

export interface BuildOmniboxViewResult {
  parsed: ParsedOmniboxQuery
  effectiveScope: OmniboxScope
  effectiveContextOnly: boolean
  sections: OmniboxSection[]
  rows: OmniboxItem[]
  scopeCounts: OmniboxScopeCounts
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

type SectionOptions = Pick<OmniboxSection, 'sectionId' | 'title' | 'icon' | 'count' | 'viewAllScope' | 'filterToSurfaceAction' | 'directoryAction'>

export function buildQuotaSection(input: Readonly<SectionOptions & Pick<OmniboxSection, 'key' | 'zone'> & {
  items: readonly OmniboxItem[]
  quota: number
  seenIds: Set<string>
}>): OmniboxSection | null {
  if (input.quota <= 0 || input.items.length === 0) return null
  const eligible = input.items.filter((item) => !input.seenIds.has(item.id))
  if (eligible.length === 0) return null
  const picked = eligible.slice(0, input.quota)
  for (const item of picked) input.seenIds.add(item.id)
  const { key, zone, sectionId, title, icon, count, viewAllScope, filterToSurfaceAction, directoryAction } = input
  return {
    key, zone, items: picked, totalCount: eligible.length,
    ...(sectionId !== undefined ? { sectionId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(viewAllScope !== undefined ? { viewAllScope } : {}),
    ...(filterToSurfaceAction !== undefined ? { filterToSurfaceAction } : {}),
    ...(directoryAction !== undefined ? { directoryAction } : {}),
  }
}

const dedupTabKeyOf = (item: OmniboxItem): string | undefined => (item.kind === 'message' ? undefined : item.workspaceTabKey)

class DedupTracker {
  readonly ids: Set<string>
  readonly tabKeys: Set<string>
  constructor(ids?: Iterable<string>, tabKeys?: Iterable<string>) {
    this.ids = new Set(ids)
    this.tabKeys = new Set(tabKeys)
  }
  has(item: OmniboxItem): boolean {
    return this.ids.has(item.id) || this.hasTab(item)
  }
  hasTab(item: OmniboxItem): boolean {
    const k = dedupTabKeyOf(item)
    return k !== undefined && this.tabKeys.has(k)
  }
  mark(item: OmniboxItem): void {
    this.ids.add(item.id)
    const k = dedupTabKeyOf(item)
    if (k !== undefined) this.tabKeys.add(k)
  }
  take(items: ReadonlyArray<OmniboxItem>, limit?: number): OmniboxItem[] {
    const filtered = deduplicateById(items).filter((i) => !this.has(i))
    const picked = limit !== undefined ? filtered.slice(0, limit) : filtered
    for (const i of picked) this.mark(i)
    return picked
  }
}

function deduplicateById<T extends OmniboxItem>(items: ReadonlyArray<T>): T[] {
  const seen = new Set<string>()
  return items.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
}

function applyIntentSwap(item: OmniboxItem, opts: { inPagesScope: boolean; hasSettingIntent: boolean }): OmniboxItem {
  const swap = item.settingIntentSwap
  if (!swap || (!opts.hasSettingIntent && !(opts.inPagesScope && swap.swapInPagesScope === true))) return item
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
  if (a.item.conv && b.item.conv) {
    const autoDiff = (a.item.conv.ownedBy === 'helmx' ? 1 : 0) - (b.item.conv.ownedBy === 'helmx' ? 1 : 0)
    if (autoDiff !== 0) return autoDiff
    const archDiff = (isConversationArchived(a.item.conv) ? 1 : 0) - (isConversationArchived(b.item.conv) ? 1 : 0)
    if (archDiff !== 0) return archDiff
    if (b.item.conv.updatedAt !== a.item.conv.updatedAt) return b.item.conv.updatedAt - a.item.conv.updatedAt
    return b.item.conv.id - a.item.conv.id
  }
  return a.originalIdx - b.originalIdx
}

function pushSimpleSection(
  sections: OmniboxSection[],
  key: OmniboxSection['key'],
  zone: OmniboxSection['zone'],
  items: OmniboxItem[],
  opts?: SectionOptions & { totalCount?: number },
): void {
  if (items.length) sections.push({ key, zone, items, totalCount: items.length, ...opts })
}

function resolveSectionOrder<T extends OmniboxSectionOrderKey>(
  order: ReadonlyArray<OmniboxSectionOrderKey> | undefined,
  defaults: ReadonlyArray<T>,
): T[] {
  if (!order?.length) return [...defaults]
  const allowed = new Set<OmniboxSectionOrderKey>(defaults)
  const out: T[] = []
  for (const k of order) if (allowed.has(k) && !out.includes(k as T)) out.push(k as T)
  for (const d of defaults) if (!out.includes(d)) out.push(d)
  return out
}

function orderOpenTabsByMru(items: ReadonlyArray<OmniboxItem>): OmniboxItem[] {
  return items.length <= 1 ? [...items] : [...items].sort((a, b) => (a.workspaceTabMruRank ?? Number.MAX_SAFE_INTEGER) - (b.workspaceTabMruRank ?? Number.MAX_SAFE_INTEGER))
}

function buildGroupedOpenTabSections(
  openTabItems: ReadonlyArray<OmniboxItem>,
  tabGroups: ReadonlyArray<OmniboxTabGroupBucket> | undefined,
): OmniboxSection[] {
  if (openTabItems.length === 0) return []
  if (tabGroups?.length && openTabItems.length >= OMNIBOX_TAB_GROUP_THRESHOLD) {
    const byKey = new Map<string, OmniboxItem>()
    for (const i of openTabItems) if (i.workspaceTabKey && !byKey.has(i.workspaceTabKey)) byKey.set(i.workspaceTabKey, i)
    const assigned = new Set<string>()
    const populated: Array<{ bucket: OmniboxTabGroupBucket; items: OmniboxItem[] }> = []
    for (const bucket of tabGroups) {
      const items: OmniboxItem[] = []
      for (const k of bucket.itemKeys) {
        if (assigned.has(k)) continue
        const found = byKey.get(k)
        if (found) { assigned.add(k); items.push({ ...found, subtitle: found.groupedSubtitle }) }
      }
      if (items.length > 0) populated.push({ bucket, items })
    }
    if (populated.length >= 2) {
      const sections: OmniboxSection[] = populated.map(({ bucket, items }) => ({
        key: 'open-tabs', sectionId: `open-tabs:${bucket.id}`, title: bucket.label,
        ...(bucket.icon !== undefined ? { icon: bucket.icon } : {}),
        count: items.length, zone: 'sync', items, totalCount: items.length,
        ...(bucket.directoryLabel && bucket.directoryTarget ? { directoryAction: { label: bucket.directoryLabel, target: bucket.directoryTarget } } : {}),
      }))
      const leftover = openTabItems.filter((i) => !i.workspaceTabKey || !assigned.has(i.workspaceTabKey))
      if (leftover.length > 0) sections.push({ key: 'open-tabs', sectionId: 'open-tabs:__ungrouped', zone: 'sync', items: leftover, totalCount: leftover.length })
      return sections
    }
  }
  return [{ key: 'open-tabs', zone: 'sync', items: [...openTabItems], totalCount: openTabItems.length }]
}

function compareRankedAsync(a: ScoredItem, b: ScoredItem): number {
  return b.affinityRank - a.affinityRank || b.score - a.score || a.originalIdx - b.originalIdx
}

function projectRemoteHit(item: OmniboxItem, activeSurface: OmniboxSurfaceContext | undefined, originalIdx: number, score: number): ScoredItem {
  const affinity = computeItemSurfaceAffinity(item, activeSurface)
  return { item, score, tier: 1, affinity, affinityRank: affinityRank(affinity), isExactTopHit: false, originalIdx }
}

function sortPluginHitsByAffinityAndScore(items: ReadonlyArray<OmniboxItem>, activeSurface: OmniboxSurfaceContext | undefined): ScoredItem[] {
  return deduplicateById(items)
    .map((item, index) => projectRemoteHit(item, activeSurface, index, item.providerScore ?? 0))
    .sort(compareRankedAsync)
}

function buildSurfaceSectionDecoration(input: BuildOmniboxViewInput, includeFilterButton: boolean): Pick<OmniboxSection, 'title' | 'filterToSurfaceAction'> {
  const label = input.activeSurfaceSpec?.label?.trim()
  if (!label) return {}
  return {
    title: input.formatSurfaceSectionTitle ? input.formatSurfaceSectionTitle(label) : label,
    ...(includeFilterButton && input.activeSurfaceSpec?.filterable !== false
      ? { filterToSurfaceAction: { label: input.formatFilterToSurfaceLabel ? input.formatFilterToSurfaceLabel(label) : label } }
      : {}),
  }
}

function pickExactTopHitSection(
  parsed: ParsedOmniboxQuery,
  sources: Record<'conversations' | 'commands' | 'pages' | 'tabs', ReadonlyArray<ScoredItem>>,
  tracker: DedupTracker,
): OmniboxSection | null {
  const candidates = (['conversations', 'commands', 'pages', 'tabs'] as const)
    .map((source) => ({ source, entry: sources[source][0] }))
    .filter((c): c is { source: keyof typeof sources; entry: ScoredItem } => c.entry?.isExactTopHit === true)
  if (candidates.length === 0) return null
  candidates.sort((a, b) => {
    if (parsed.exactConversationId !== null || parsed.numericId !== null) {
      if (a.source === 'conversations' && b.source !== 'conversations') return -1
      if (b.source === 'conversations' && a.source !== 'conversations') return 1
    }
    return b.entry.score - a.entry.score || b.entry.affinityRank - a.entry.affinityRank
  })
  const winner = candidates[0]!.entry.item
  tracker.mark(winner)
  return { key: 'top-hit', zone: 'top', items: [{ ...winner, group: 'top-hit' }], totalCount: 1 }
}

function buildActivityBucketSections(
  items: ReadonlyArray<OmniboxItem>,
  overviewAction?: OmniboxSection['directoryAction'],
  markAllDoneReadLabel?: string,
): OmniboxSection[] {
  if (items.length === 0) return []
  const byGroup = new Map<'activity-needs' | 'activity-done' | 'activity-running', OmniboxItem[]>(ACTIVITY_GROUPS.map((g) => [g, []]))
  for (const item of items) {
    const key = item.group === 'activity-needs' || item.group === 'activity-done' || item.group === 'activity-running'
      ? item.group
      : item.activity?.bucket === 'needs_attention' ? 'activity-needs' : item.activity?.bucket === 'unread_done' ? 'activity-done' : 'activity-running'
    byGroup.get(key)!.push(item)
  }
  const out: OmniboxSection[] = []
  let attachedOverview = false
  for (const key of ACTIVITY_GROUPS) {
    const bucket = byGroup.get(key)!
    if (bucket.length === 0) continue
    const directoryAction = !attachedOverview ? overviewAction : undefined
    if (directoryAction) attachedOverview = true
    const sectionAction: OmniboxSection['sectionAction'] =
      key === 'activity-done' && markAllDoneReadLabel && bucket.some((i) => resolveOmniboxItemDismissAction(i) !== null)
        ? { id: 'mark-all-done-read', label: markAllDoneReadLabel }
        : undefined
    out.push({
      key, zone: 'sync', items: bucket, count: bucket.length, totalCount: bucket.length,
      ...(directoryAction ? { directoryAction } : {}),
      ...(sectionAction ? { sectionAction } : {}),
    })
  }
  return out
}

function collectTabKeys(entries: ReadonlyArray<ScoredItem>): Set<string> {
  return new Set(entries.map((e) => e.item.workspaceTabKey).filter((k): k is string => k !== undefined))
}

function finalizeView(
  parsed: ParsedOmniboxQuery,
  effectiveContextOnly: boolean,
  sections: OmniboxSection[],
  scopeCounts: OmniboxScopeCounts,
  hasMoreLocal = false,
): BuildOmniboxViewResult {
  return { parsed, effectiveScope: parsed.effectiveScope, effectiveContextOnly, sections, rows: sections.flatMap((s) => s.items), scopeCounts, hasMoreLocal }
}

const makeActivityOverviewAction = (input: BuildOmniboxViewInput, activeSurface?: OmniboxSurfaceContext): OmniboxSection['directoryAction'] =>
  activeSurface?.kind !== 'overview' && input.formatActivityOverviewLabel
    ? { label: input.formatActivityOverviewLabel(), target: { kind: 'overview' } }
    : undefined

type ItemList = readonly OmniboxItem[]
interface ScopePools {
  activity: ItemList
  openTabs: ItemList
  closedTabs: ItemList
  pages: ItemList
  commands: ItemList
  conversations: ItemList
  asyncPages?: ItemList
  asyncFiles?: ItemList
  asyncCommands?: ItemList
  messages?: ItemList
}

function dedicatedView(
  input: BuildOmniboxViewInput,
  parsed: ParsedOmniboxQuery,
  contextOnly: boolean,
  counts: OmniboxScopeCounts,
  pools: ScopePools,
  activityOverview: OmniboxSection['directoryAction'],
  overviewAction?: OmniboxSection['directoryAction'],
): BuildOmniboxViewResult {
  const empty = parsed.searchText === ''
  const sections: OmniboxSection[] = []
  const markAll = input.formatActivityMarkAllReadLabel?.()
  let truncated = false
  const slice = (items: ItemList, zone: 'sync' | 'async') => {
    const visible = items.slice(0, scopeLimit(input, contextOnly, zone))
    if (visible.length < items.length) truncated = true
    return visible
  }
  const add = (key: OmniboxSection['key'], zone: 'sync' | 'async', list: ItemList = [], directoryAction?: OmniboxSection['directoryAction']) => {
    const items = slice(list, zone)
    // Empty-state recents reorder the pool but don't increase the catalog count.
    const total = empty && (key === 'pages' || key === 'commands' || key === 'conversations') ? counts[key] : list.length
    pushSimpleSection(sections, key, zone, items, {
      totalCount: contextOnly ? items.length : total,
      ...(directoryAction ? { directoryAction } : {}),
    })
  }
  switch (parsed.effectiveScope) {
    case 'activity': {
      sections.push(...buildActivityBucketSections(slice(pools.activity, 'sync'), activityOverview, markAll))
      break
    }
    case 'tabs':
      if (empty) {
        sections.push(...buildGroupedOpenTabSections(pools.openTabs, input.tabGroups))
        pushSimpleSection(sections, 'closed-tabs', 'sync', [...pools.closedTabs])
      } else {
        add('open-tabs', 'sync', pools.openTabs)
        add('closed-tabs', 'sync', pools.closedTabs)
      }
      break
    case 'pages':
      add('pages', 'sync', pools.pages)
      add('resources', 'async', pools.asyncPages)
      add('files', 'async', pools.asyncFiles)
      break
    case 'commands':
      add('commands', 'sync', pools.commands)
      add('resources', 'async', pools.asyncCommands)
      break
    case 'conversations':
      add('conversations', 'sync', pools.conversations, overviewAction)
      add('messages', 'async', pools.messages, pools.conversations.length ? undefined : overviewAction)
      break
  }
  return finalizeView(parsed, contextOnly, sections, counts, truncated)
}

function scopeLimit(input: BuildOmniboxViewInput, contextOnly: boolean, zone: 'sync' | 'async'): number {
  if (input.expanded === true) return zone === 'sync' ? EXPANDED_SCOPE_SYNC_LIMIT : EXPANDED_SCOPE_ASYNC_LIMIT
  if (contextOnly) return zone === 'sync' ? CONTEXT_ONLY_SYNC_LIMIT : CONTEXT_ONLY_ASYNC_LIMIT
  return zone === 'sync' ? DEDICATED_SCOPE_SYNC_LIMIT : DEDICATED_SCOPE_ASYNC_LIMIT
}

function buildEmptyStateView(
  input: BuildOmniboxViewInput,
  parsed: ParsedOmniboxQuery,
  activeSurface: OmniboxSurfaceContext | undefined,
  contextOnly: boolean,
): BuildOmniboxViewResult {
  const filter = (items: ItemList) => contextOnly
    ? items.filter((item) => computeItemSurfaceAffinity(item, activeSurface) !== 'none') : items
  const activity = filter(deduplicateById(input.activityItems ?? []))
  const openTabs = filter(deduplicateById(input.openTabItems ?? []))
  const closedTabs = filter(deduplicateById(input.closedTabItems ?? []))
  const inactive = orderOpenTabsByMru(openTabs).filter((tab) => tab.workspaceTabActive !== true)
  const suggestions = sortPluginHitsByAffinityAndScore(input.asyncSuggestItems ?? [], activeSurface)
    .filter((entry) => !contextOnly || entry.affinity !== 'none').map((entry) => entry.item)
  const activityOverview = makeActivityOverviewAction(input, activeSurface)
  const decoration = parsed.effectiveScope === 'all' ? buildSurfaceSectionDecoration(input, !contextOnly) : undefined
  const curated = filter(input.activeSurfaceSpec?.emptyStateItems ?? [])
  const surface = [...suggestions, ...curated]
  const context = deduplicateById(filter(input.contextItems))
  const pages = filter(input.pageItems)
  const commands = filter(input.commandItems)
  const conversations = filter(input.conversationItems)
  const recentPages: OmniboxItem[] = []
  if (!contextOnly) {
    const pageById = new Map(pages.map((item) => [item.id, item]))
    for (const entry of input.frecencyEntries ?? []) {
      if (recentPages.length >= EMPTY_STATE_RECENT_PAGES_LIMIT) break
      const item = pageById.get(entry.id)
      if (item && item.recentEligible !== false) recentPages.push({ ...item, group: 'recent' })
    }
  }

  const sections: OmniboxSection[] = []
  const quick = (item: OmniboxItem) => item.emptyStateVisible === true
  let hasMore = false
  if (contextOnly) {
    const tracker = new DedupTracker(context.map((item) => item.id))
    const candidates = tracker.take([...inactive, ...surface, ...pages, ...commands, ...conversations])
    const visible = candidates.slice(0, Math.max(0, scopeLimit(input, true, 'sync') - context.length))
    hasMore = candidates.length > visible.length
    pushSimpleSection(sections, 'context', 'sync', context)
    pushSimpleSection(sections, 'surface-context', 'sync', visible, decoration)
  } else {
    const tracker = new DedupTracker()
    const addTabs = (key: 'open-tabs' | 'closed-tabs', list: ItemList, limit: number, totalCount: number) => {
      const items = tracker.take(list, limit)
      pushSimpleSection(sections, key, 'sync', items, { totalCount, ...(totalCount > items.length ? { viewAllScope: 'tabs' } : {}) })
    }
    addTabs('open-tabs', inactive, EMPTY_STATE_OPEN_TABS_LIMIT, openTabs.length)
    pushSimpleSection(sections, 'context', 'sync', tracker.take(context))
    if (activeSurface) pushSimpleSection(sections, 'surface-context', 'sync',
      tracker.take(surface, EMPTY_STATE_SURFACE_CONTEXT_LIMIT), decoration)
    pushSimpleSection(sections, 'recent', 'sync', tracker.take([...input.recentConversationItems, ...recentPages]))
    addTabs('closed-tabs', closedTabs, EMPTY_STATE_CLOSED_TABS_LIMIT, closedTabs.length)
    pushSimpleSection(sections, 'quick', 'sync', tracker.take([...pages.filter(quick), ...commands.filter(quick)]))
  }

  const inScope = (scope: DedicatedOmniboxScope) => contextOnly ? surface.filter((item) => item.scope === scope) : []
  const pagePool = contextOnly ? deduplicateById([...inScope('pages'), ...pages]) : pages
  const commandPool = deduplicateById([...context, ...inScope('commands'), ...commands])
  const conversationPool = contextOnly ? deduplicateById([...curated.filter((item) => item.scope === 'conversations'), ...conversations]) : conversations
  const counts = {
    all: sections.reduce((total, section) => total + section.items.length, 0),
    activity: activity.length, tabs: openTabs.length, pages: pagePool.length,
    commands: commandPool.length, conversations: conversationPool.length,
  }
  if (parsed.effectiveScope === 'all') return finalizeView(parsed, contextOnly, sections, counts, hasMore)
  const prioritized = contextOnly ? pagePool : deduplicateById([...recentPages, ...pages.filter(quick), ...pages])
  return dedicatedView(input, parsed, contextOnly, counts, {
    activity, openTabs, closedTabs,
    pages: prioritized.map((item) => applyIntentSwap(item, { inPagesScope: true, hasSettingIntent: false })),
    commands: commandPool,
    conversations: contextOnly ? conversationPool : deduplicateById([...input.recentConversationItems, ...conversations]),
  }, activityOverview)
}

function buildSearchPools(
  input: BuildOmniboxViewInput,
  parsed: ParsedOmniboxQuery,
  activeSurface: OmniboxSurfaceContext | undefined,
  frecencyEntries: ReadonlyArray<FrecencyEntry>,
  nowMs: number,
  filterToSurface: boolean,
) {
  const frecencyById = indexFrecencyEntries(frecencyEntries)
  const pageSwapOpts = { inPagesScope: parsed.effectiveScope === 'pages', hasSettingIntent: parsed.hasSettingIntent }

  const scoreList = (items: ReadonlyArray<OmniboxItem>, mode: 'page' | 'workspace-file' | 'regular' = 'regular'): ScoredItem[] => {
    const out: ScoredItem[] = []
    items.forEach((raw, originalIdx) => {
      const item = mode === 'page' ? applyIntentSwap(raw, pageSwapOpts) : raw
      const affinity = computeItemSurfaceAffinity(item, activeSurface)
      const rank = affinityRank(affinity)
      const recency = computeFrecencyBonus(frecencyById.get(item.id), nowMs)
      const surfaceBonus = computeAffinityBonus(affinity)
      const workspaceFile = mode === 'workspace-file'
      const match = scoreOmniboxItem(item, parsed, recency, surfaceBonus, workspaceFile ? 0 : computeOpenTabBonus(item.workspaceTabMruRank))
      if (!match) {
        if (workspaceFile && 'serverQuery' in raw && raw.serverQuery === parsed.searchText) {
          out.push({ item, score: 520 + recency + surfaceBonus, tier: 2, isExactTopHit: false, affinity, affinityRank: rank, originalIdx })
        }
        return
      }
      const subtitle = !workspaceFile && match.matchedModelName && input.formatMatchedModelSubtitle
        ? input.formatMatchedModelSubtitle(match.matchedModelName, item.subtitle) : item.subtitle
      out.push({
        item: { ...item, ...(subtitle !== undefined ? { subtitle } : {}), titleHighlights: match.titleHighlights, ...(match.subtitleHighlights ? { subtitleHighlights: match.subtitleHighlights } : {}) },
        score: match.score, tier: match.tier, isExactTopHit: match.isExactTopHit, affinity, affinityRank: rank, originalIdx,
      })
    })
    return out.sort(compareScoredSync)
  }

  const activity = scoreList(deduplicateById(input.activityItems ?? []))
  const openTabs = scoreList(deduplicateById(input.openTabItems ?? []))
  const closedTabs = scoreList(deduplicateById(input.closedTabItems ?? []))
  const pages = scoreList(input.pageItems, 'page')
  const commands = scoreList(deduplicateById([...input.contextItems, ...input.commandItems]))
  const conversations = scoreList(input.conversationItems)

  const canonicalPageKeys = collectTabKeys(pages)
  const extraOpenPageTabs = openTabs.filter((e) => e.item.workspaceTabKey?.startsWith('screen:') && !canonicalPageKeys.has(e.item.workspaceTabKey))
  const represented = new Set([...canonicalPageKeys, ...collectTabKeys(conversations), ...collectTabKeys(extraOpenPageTabs)])
  const isExtraTab = ({ item }: ScoredItem) => !item.workspaceTabKey || !represented.has(item.workspaceTabKey)
  const extraTabs = openTabs.filter(isExtraTab).length + closedTabs.filter(isExtraTab).length

  const plugins = sortPluginHitsByAffinityAndScore(input.asyncPluginItems, activeSurface)
  const files = scoreList(deduplicateById(input.asyncFileItems ?? []), 'workspace-file')

  const matchedConvIds = new Set(conversations.map((e) => e.item.conv?.id).filter((id): id is number => id !== undefined))
  const seenMsgIds = new Set<string>()
  const messages: ScoredItem[] = []
  input.asyncMessageItems.forEach((item, idx) => {
    if (seenMsgIds.has(item.id)) return
    const navConv = item.intent.type === 'navigate' && item.intent.target.kind === 'conversation' ? item.intent : null
    if (parsed.exactConversationId !== null && (!navConv || (navConv.target.kind === 'conversation' && navConv.target.conversationId !== parsed.exactConversationId))) return
    if (navConv && navConv.target.kind === 'conversation' && !navConv.highlightEntryId && matchedConvIds.has(navConv.target.conversationId)) return
    seenMsgIds.add(item.id)
    messages.push(projectRemoteHit(item, activeSurface, idx, 0))
  })
  messages.sort(compareRankedAsync)

  // Count non-canonical tabs against all local hits before filtering by surface.
  const pools = { activity, openTabs, closedTabs, pages, extraOpenPageTabs, commands, conversations, plugins, files, messages }
  if (filterToSurface) {
    for (const key of Object.keys(pools) as Array<keyof typeof pools>) {
      pools[key] = pools[key].filter((entry) => entry.affinity !== 'none')
    }
  }
  const activeExtraPageKeys = collectTabKeys(pools.extraOpenPageTabs)
  const pluginItems = pools.plugins.map((e) => e.item)
  return {
    ...pools,
    asyncPages: pluginItems.filter((i) => i.scope === 'pages' && (!i.workspaceTabKey || !activeExtraPageKeys.has(i.workspaceTabKey))),
    asyncCommands: pluginItems.filter((i) => i.scope === 'commands'),
    extraTabs,
  }
}

export function buildOmniboxView(input: BuildOmniboxViewInput): BuildOmniboxViewResult {
  const nowMs = input.nowMs ?? Date.now()
  const frecencyEntries = input.frecencyEntries ?? []
  const parsed = parseOmniboxQuery(input.query, input.scope)
  const activeSurface = input.activeSurface ?? input.activeSurfaceSpec?.surface
  const effectiveContextOnly = input.contextOnly === true && parsed.prefixMode === null && activeSurface !== undefined
  if (parsed.searchText === '') return buildEmptyStateView(input, parsed, activeSurface, effectiveContextOnly)

  const pools = buildSearchPools(input, parsed, activeSurface, frecencyEntries, nowMs, effectiveContextOnly)
  const syncOrder = resolveSectionOrder(input.activeSurfaceSpec?.sectionOrder, DEFAULT_SYNC_ORDER)
  const asyncOrder = resolveSectionOrder(input.activeSurfaceSpec?.sectionOrder, DEFAULT_ASYNC_ORDER)
  const syncLimit = scopeLimit(input, effectiveContextOnly, 'sync')
  const asyncLimit = scopeLimit(input, effectiveContextOnly, 'async')
  const overviewQuery = splitSearchTerms(parsed.searchText).join(' ').trim()
  const overviewAction: OmniboxSection['directoryAction'] = overviewQuery && parsed.exactConversationId === null && input.formatOverviewFilterLabel
    ? { label: input.formatOverviewFilterLabel(), target: { kind: 'overview', params: { q: overviewQuery } } }
    : undefined

  const activityOverview = makeActivityOverviewAction(input, activeSurface)
  const pagesTotal = pools.pages.length + pools.extraOpenPageTabs.length + pools.asyncPages.length + pools.files.length
  const commandsTotal = pools.commands.length + pools.asyncCommands.length
  const conversationsTotal = pools.conversations.length + pools.messages.length
  const scopeCounts: OmniboxScopeCounts = {
    all: pagesTotal + commandsTotal + conversationsTotal + (effectiveContextOnly ? 0 : pools.extraTabs),
    activity: pools.activity.length,
    tabs: pools.openTabs.length + pools.closedTabs.length,
    pages: pagesTotal,
    commands: commandsTotal,
    conversations: conversationsTotal,
  }

  const sections: OmniboxSection[] = []
  let hasMoreLocal = false
  const remote = {
    resources: pools.plugins.map((e) => e.item),
    files: pools.files.map((e) => e.item),
    messages: pools.messages.map((e) => e.item),
  }

  if (parsed.effectiveScope === 'all') {
    const tracker = new DedupTracker()
    const topHit = pickExactTopHitSection(parsed, { conversations: pools.conversations, commands: pools.commands, pages: pools.pages, tabs: pools.openTabs }, tracker)
    if (topHit) sections.push(topHit)

    if (effectiveContextOnly) {
      const combinedSync: ScoredItem[] = []
      for (const list of [pools.openTabs, pools.pages, pools.commands, pools.conversations]) {
        for (const e of list) if (!tracker.has(e.item)) { tracker.mark(e.item); combinedSync.push(e) }
      }
      combinedSync.sort(compareScoredSync)
      const visibleSync = combinedSync.slice(0, syncLimit)
      if (combinedSync.length > visibleSync.length) hasMoreLocal = true
      pushSimpleSection(sections, 'surface-context', 'sync', visibleSync.map((e) => e.item), buildSurfaceSectionDecoration(input, false))

      for (const key of asyncOrder) {
        const available = remote[key].filter((i) => !tracker.has(i))
        const visible = available.slice(0, asyncLimit)
        if (available.length > visible.length) hasMoreLocal = true
        pushSimpleSection(sections, key, 'async', visible)
      }
    } else {
      if (activeSurface !== undefined) {
        const surfTracker = new DedupTracker(tracker.ids, tracker.tabKeys)
        const sources = [
          { zone: 'sync', entries: [...pools.openTabs, ...pools.pages, ...pools.commands, ...pools.conversations] },
          { zone: 'async', entries: [...pools.plugins, ...pools.files, ...pools.messages.filter((e) => e.affinity === 'primary')] },
        ] as const
        const candidates: Array<{ entry: ScoredItem; isAsync: boolean }> = []
        for (const { zone, entries } of sources) {
          const isAsync = zone === 'async'
          for (const entry of entries) {
            const { item } = entry
            if (entry.affinity === 'none' || surfTracker.has(item)) continue
            if (!isAsync && activeSurface.kind === 'overview' && (item.kind === 'conversation' || item.conv !== undefined)) continue
            surfTracker.mark(item)
            candidates.push({ entry, isAsync })
          }
        }
        candidates.sort((a, b) =>
          b.entry.affinityRank - a.entry.affinityRank
          || Number(a.isAsync) - Number(b.isAsync)
          || (a.isAsync ? 0 : a.entry.tier - b.entry.tier)
          || b.entry.score - a.entry.score,
        )
        const surfaceSection = buildQuotaSection({
          key: 'surface-context', zone: 'sync', items: candidates.map(({ entry }) => entry.item),
          quota: ALL_SCOPE_QUOTAS.surfaceContext, seenIds: tracker.ids, ...buildSurfaceSectionDecoration(input, true),
        })
        if (surfaceSection) {
          for (const item of surfaceSection.items) tracker.mark(item)
          sections.push(surfaceSection)
        }
      }

      const pushQuota = (
        key: OmniboxSection['key'], zone: 'sync' | 'async', items: ItemList,
        quota: number, viewAll: DedicatedOmniboxScope, total?: number,
      ) => {
        // Async sources are independent: each excludes visible local hits only.
        const seenIds = zone === 'sync' ? tracker.ids : new Set(tracker.ids)
        const section = buildQuotaSection({ key, zone, items: items.filter((item) => !tracker.hasTab(item)), quota, seenIds })
        if (!section) return
        if (zone === 'sync') for (const item of section.items) tracker.mark(item)
        if (section.totalCount > section.items.length) section.viewAllScope = viewAll
        if (total !== undefined) section.totalCount = total
        sections.push(section)
      }
      pushQuota('open-tabs', 'sync', pools.openTabs.map((s) => s.item), ALL_SCOPE_QUOTAS.openTabs, 'tabs', pools.openTabs.length)
      for (const key of syncOrder) pushQuota(key, 'sync', pools[key].map((s) => s.item), ALL_SCOPE_QUOTAS[key], key, scopeCounts[key])
      pushQuota('closed-tabs', 'sync', pools.closedTabs.map((s) => s.item), ALL_SCOPE_QUOTAS.closedTabs, 'tabs', pools.closedTabs.length)
      for (const key of asyncOrder) pushQuota(key, 'async', remote[key], ALL_SCOPE_QUOTAS[key], key === 'messages' ? 'conversations' : 'pages')
    }
  } else {
    return dedicatedView(input, parsed, effectiveContextOnly, scopeCounts, {
      activity: pools.activity.map((s) => s.item),
      openTabs: pools.openTabs.map((s) => s.item),
      closedTabs: pools.closedTabs.map((s) => s.item),
      pages: [...pools.extraOpenPageTabs, ...pools.pages].sort(compareScoredSync).map((s) => s.item),
      commands: pools.commands.map((s) => s.item),
      conversations: pools.conversations.map((s) => s.item),
      asyncPages: pools.asyncPages,
      asyncFiles: remote.files,
      asyncCommands: pools.asyncCommands,
      messages: remote.messages,
    }, activityOverview, overviewAction)
  }

  return finalizeView(parsed, effectiveContextOnly, sections, scopeCounts, hasMoreLocal)
}

export function resolveSelectedIndex(rows: ReadonlyArray<{ readonly id: string }>, selectedId: string | null): number {
  if (rows.length === 0) return -1
  const idx = selectedId !== null ? rows.findIndex((row) => row.id === selectedId) : -1
  return idx !== -1 ? idx : 0
}
