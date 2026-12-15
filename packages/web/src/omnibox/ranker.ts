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

interface SearchPools {
  activity: ScoredItem[]
  openTabs: ScoredItem[]
  closedTabs: ScoredItem[]
  pages: ScoredItem[]
  extraOpenPageTabs: ScoredItem[]
  commands: ScoredItem[]
  conversations: ScoredItem[]
  plugins: Array<{ item: OmniboxItem; affinity: OmniboxAffinityLevel; rank: 0 | 1 | 2 }>
  files: ScoredItem[]
  messages: Array<{ item: OmniboxItem; affinity: OmniboxAffinityLevel; rank: 0 | 1 | 2; idx: number }>
  asyncPages: OmniboxItem[]
  asyncCommands: OmniboxItem[]
  extraNonCanonicalOpen: number
  extraNonCanonicalClosed: number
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
    if (this.ids.has(item.id)) return true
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
  opts?: { totalCount?: number; viewAllScope?: DedicatedOmniboxScope; directoryAction?: OmniboxSection['directoryAction']; decoration?: Pick<OmniboxSection, 'title' | 'filterToSurfaceAction'> },
): void {
  if (items.length === 0) return
  sections.push({
    key, zone, items, totalCount: opts?.totalCount ?? items.length,
    ...(opts?.viewAllScope !== undefined ? { viewAllScope: opts.viewAllScope } : {}),
    ...(opts?.directoryAction !== undefined ? { directoryAction: opts.directoryAction } : {}),
    ...opts?.decoration,
  })
}

function pushTrackedQuotaSection(
  sections: OmniboxSection[],
  opts: {
    key: OmniboxSection['key']
    zone: OmniboxSection['zone']
    items: ReadonlyArray<OmniboxItem>
    quota: number
    tracker: DedupTracker
    mutateSeen?: boolean
    totalCountOverride?: number
    viewAllWhenTruncated?: DedicatedOmniboxScope
  },
): void {
  const preFiltered = opts.items.filter((i) => { const k = dedupTabKeyOf(i); return k === undefined || !opts.tracker.tabKeys.has(k) })
  const seenIds = opts.mutateSeen === false ? new Set(opts.tracker.ids) : opts.tracker.ids
  const section = buildQuotaSection({ key: opts.key, zone: opts.zone, items: preFiltered, quota: opts.quota, seenIds })
  if (section === null) return
  if (opts.mutateSeen !== false) {
    for (const i of section.items) { const k = dedupTabKeyOf(i); if (k !== undefined) opts.tracker.tabKeys.add(k) }
  }
  sections.push({
    ...section,
    ...(opts.totalCountOverride !== undefined ? { totalCount: opts.totalCountOverride } : {}),
    ...(section.totalCount > section.items.length && opts.viewAllWhenTruncated !== undefined ? { viewAllScope: opts.viewAllWhenTruncated } : {}),
  })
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

function sortPluginHitsByAffinityAndScore(items: ReadonlyArray<OmniboxItem>, activeSurface: OmniboxSurfaceContext | undefined) {
  return deduplicateById(items)
    .map((item, idx) => { const affinity = computeItemSurfaceAffinity(item, activeSurface); return { item, idx, affinity, rank: affinityRank(affinity), score: item.providerScore ?? 0 } })
    .sort((a, b) => b.rank - a.rank || b.score - a.score || a.idx - b.idx)
    .map(({ item, affinity, rank }) => ({ item, affinity, rank }))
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

function fillDedicatedScope(
  sections: OmniboxSection[],
  scope: DedicatedOmniboxScope,
  pools: {
    activity: ReadonlyArray<OmniboxItem>
    openTabs: ReadonlyArray<OmniboxItem>
    closedTabs: ReadonlyArray<OmniboxItem>
    pages: ReadonlyArray<OmniboxItem>
    pagesTotalCount?: number
    commands: ReadonlyArray<OmniboxItem>
    commandsTotalCount?: number
    conversations: ReadonlyArray<OmniboxItem>
    conversationsTotalCount?: number
    asyncPages?: ReadonlyArray<OmniboxItem>
    asyncFiles?: ReadonlyArray<OmniboxItem>
    asyncCommands?: ReadonlyArray<OmniboxItem>
    messages?: ReadonlyArray<OmniboxItem>
  },
  opts: {
    syncLimit: number
    asyncLimit: number
    useSlicedTotalCount: boolean
    groupOpenTabs?: ReadonlyArray<OmniboxTabGroupBucket>
    overviewAction?: OmniboxSection['directoryAction']
    activityOverviewAction?: OmniboxSection['directoryAction']
    markAllDoneReadLabel?: string
  },
): boolean {
  let truncated = false
  const push = (
    key: OmniboxSection['key'],
    zone: 'sync' | 'async',
    list: ReadonlyArray<OmniboxItem>,
    totalOverride?: number,
    directoryAction?: OmniboxSection['directoryAction'],
  ) => {
    const limit = zone === 'sync' ? opts.syncLimit : opts.asyncLimit
    const items = list.slice(0, limit)
    if (list.length > items.length) truncated = true
    pushSimpleSection(sections, key, zone, items, {
      totalCount: opts.useSlicedTotalCount ? items.length : (totalOverride ?? list.length),
      ...(directoryAction ? { directoryAction } : {}),
    })
  }

  switch (scope) {
    case 'activity': {
      const sliced = pools.activity.slice(0, opts.syncLimit)
      if (pools.activity.length > sliced.length) truncated = true
      sections.push(...buildActivityBucketSections(sliced, opts.activityOverviewAction, opts.markAllDoneReadLabel))
      return truncated
    }
    case 'tabs':
      if (opts.groupOpenTabs !== undefined) {
        sections.push(...buildGroupedOpenTabSections(pools.openTabs, opts.groupOpenTabs))
        pushSimpleSection(sections, 'closed-tabs', 'sync', [...pools.closedTabs])
      } else {
        push('open-tabs', 'sync', pools.openTabs)
        push('closed-tabs', 'sync', pools.closedTabs)
      }
      return truncated
    case 'pages':
      push('pages', 'sync', pools.pages, pools.pagesTotalCount)
      if (pools.asyncPages) push('resources', 'async', pools.asyncPages)
      if (pools.asyncFiles) push('files', 'async', pools.asyncFiles)
      return truncated
    case 'commands':
      push('commands', 'sync', pools.commands, pools.commandsTotalCount)
      if (pools.asyncCommands) push('resources', 'async', pools.asyncCommands)
      return truncated
    case 'conversations': {
      const hasConvs = pools.conversations.length > 0
      push('conversations', 'sync', pools.conversations, pools.conversationsTotalCount, hasConvs ? opts.overviewAction : undefined)
      if (pools.messages) push('messages', 'async', pools.messages, undefined, hasConvs ? undefined : opts.overviewAction)
      return truncated
    }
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
  const openTabItems = deduplicateById(input.openTabItems ?? [])
  const closedTabItems = deduplicateById(input.closedTabItems ?? [])
  const sortedSuggest = sortPluginHitsByAffinityAndScore(input.asyncSuggestItems ?? [], activeSurface)
  const activityOverviewAction = makeActivityOverviewAction(input, activeSurface)
  const syncLimit = input.expanded === true ? EXPANDED_SCOPE_SYNC_LIMIT : (effectiveContextOnly ? CONTEXT_ONLY_SYNC_LIMIT : DEDICATED_SCOPE_SYNC_LIMIT)
  const swapOpts = { inPagesScope: true, hasSettingIntent: false }

  if (effectiveContextOnly && activeSurface !== undefined) {
    const onSurface = (item: OmniboxItem) => computeItemSurfaceAffinity(item, activeSurface) !== 'none'
    const sAct = activityItems.filter(onSurface)
    const sOpen = openTabItems.filter(onSurface)
    const sClosed = closedTabItems.filter(onSurface)
    const sCtx = deduplicateById(input.contextItems.filter(onSurface))
    const sSuggest = sortedSuggest.filter((e) => e.affinity !== 'none').map((e) => e.item)
    const sCurated = (input.activeSurfaceSpec?.emptyStateItems ?? []).filter(onSurface)
    const sPages = input.pageItems.filter(onSurface)
    const sCmds = input.commandItems.filter(onSurface)
    const sConvs = input.conversationItems.filter(onSurface)

    const tracker = new DedupTracker(sCtx.map((i) => i.id))
    const allContextual = tracker.take([
      ...orderOpenTabsByMru(sOpen).filter((t) => t.workspaceTabActive !== true),
      ...sSuggest, ...sCurated, ...sPages, ...sCmds, ...sConvs,
    ])
    const pagesPool = deduplicateById([...sSuggest.filter((i) => i.scope === 'pages'), ...sCurated.filter((i) => i.scope === 'pages'), ...sPages])
    const commandsPool = deduplicateById([...sCtx, ...sSuggest.filter((i) => i.scope === 'commands'), ...sCurated.filter((i) => i.scope === 'commands'), ...sCmds])
    const convsPool = deduplicateById([...sCurated.filter((i) => i.scope === 'conversations'), ...sConvs])
    const contextualSlice = allContextual.slice(0, Math.max(0, syncLimit - sCtx.length))

    const scopeCounts: OmniboxScopeCounts = {
      all: sCtx.length + contextualSlice.length,
      activity: sAct.length,
      tabs: sOpen.length,
      pages: pagesPool.length,
      commands: commandsPool.length,
      conversations: convsPool.length,
    }
    const sections: OmniboxSection[] = []
    let hasMoreLocal = false
    if (parsed.effectiveScope === 'all') {
      hasMoreLocal = allContextual.length > contextualSlice.length
      pushSimpleSection(sections, 'context', 'sync', sCtx)
      pushSimpleSection(sections, 'surface-context', 'sync', contextualSlice, { decoration: buildSurfaceSectionDecoration(input, false) })
    } else {
      hasMoreLocal = fillDedicatedScope(
        sections, parsed.effectiveScope,
        { activity: sAct, openTabs: sOpen, closedTabs: sClosed, pages: pagesPool.map((i) => applyIntentSwap(i, swapOpts)), commands: commandsPool, conversations: convsPool },
        { syncLimit, asyncLimit: syncLimit, useSlicedTotalCount: true, groupOpenTabs: input.tabGroups ?? [], activityOverviewAction, markAllDoneReadLabel: input.formatActivityMarkAllReadLabel?.() },
      )
    }
    return finalizeView(parsed, effectiveContextOnly, sections, scopeCounts, hasMoreLocal)
  }

  const pageById = new Map(input.pageItems.map((i) => [i.id, i]))
  const recentPageItems: OmniboxItem[] = []
  for (const e of frecencyEntries) {
    if (recentPageItems.length >= EMPTY_STATE_RECENT_PAGES_LIMIT) break
    const m = pageById.get(e.id)
    if (m && m.recentEligible !== false) recentPageItems.push({ ...m, group: 'recent' })
  }
  const allCommands = deduplicateById([...input.contextItems, ...input.commandItems])
  const tracker = new DedupTracker()
  const visOpen = tracker.take(orderOpenTabsByMru(openTabItems).filter((i) => i.workspaceTabActive !== true), EMPTY_STATE_OPEN_TABS_LIMIT)
  const ctxDedup = tracker.take(input.contextItems)
  const surfItems = activeSurface !== undefined
    ? tracker.take([...sortedSuggest.map((e) => e.item), ...(input.activeSurfaceSpec?.emptyStateItems ?? [])], EMPTY_STATE_SURFACE_CONTEXT_LIMIT)
    : []
  const recentCombined = tracker.take([...input.recentConversationItems, ...recentPageItems])
  const visClosed = tracker.take(closedTabItems, EMPTY_STATE_CLOSED_TABS_LIMIT)
  const quickCombined = tracker.take([
    ...input.pageItems.filter((i) => i.emptyStateVisible === true),
    ...input.commandItems.filter((i) => i.emptyStateVisible === true),
  ])

  const scopeCounts: OmniboxScopeCounts = {
    all: visOpen.length + ctxDedup.length + surfItems.length + recentCombined.length + visClosed.length + quickCombined.length,
    activity: activityItems.length,
    tabs: openTabItems.length,
    pages: input.pageItems.length,
    commands: allCommands.length,
    conversations: input.conversationItems.length,
  }
  const sections: OmniboxSection[] = []
  let hasMoreLocal = false
  if (parsed.effectiveScope === 'all') {
    pushSimpleSection(sections, 'open-tabs', 'sync', visOpen, { totalCount: openTabItems.length, ...(openTabItems.length > visOpen.length ? { viewAllScope: 'tabs' } : {}) })
    pushSimpleSection(sections, 'context', 'sync', ctxDedup)
    pushSimpleSection(sections, 'surface-context', 'sync', surfItems, { decoration: buildSurfaceSectionDecoration(input, true) })
    pushSimpleSection(sections, 'recent', 'sync', recentCombined)
    pushSimpleSection(sections, 'closed-tabs', 'sync', visClosed, { totalCount: closedTabItems.length, ...(closedTabItems.length > visClosed.length ? { viewAllScope: 'tabs' } : {}) })
    pushSimpleSection(sections, 'quick', 'sync', quickCombined)
  } else {
    const swappedPages = input.pageItems.map((i) => applyIntentSwap(i, swapOpts))
    const prioritizedPages = deduplicateById([
      ...recentPageItems.map((i) => applyIntentSwap(i, swapOpts)),
      ...swappedPages.filter((i) => i.emptyStateVisible === true),
      ...swappedPages,
    ])
    const convAll = deduplicateById([...input.recentConversationItems, ...input.conversationItems])
    hasMoreLocal = fillDedicatedScope(
      sections, parsed.effectiveScope,
      {
        activity: activityItems, openTabs: openTabItems, closedTabs: closedTabItems,
        pages: prioritizedPages, pagesTotalCount: input.pageItems.length,
        commands: allCommands, commandsTotalCount: allCommands.length,
        conversations: convAll, conversationsTotalCount: input.conversationItems.length,
      },
      { syncLimit, asyncLimit: syncLimit, useSlicedTotalCount: false, groupOpenTabs: input.tabGroups ?? [], activityOverviewAction, markAllDoneReadLabel: input.formatActivityMarkAllReadLabel?.() },
    )
  }
  return finalizeView(parsed, effectiveContextOnly, sections, scopeCounts, hasMoreLocal)
}

function buildSearchPools(
  input: BuildOmniboxViewInput,
  parsed: ParsedOmniboxQuery,
  activeSurface: OmniboxSurfaceContext | undefined,
  frecencyEntries: ReadonlyArray<FrecencyEntry>,
  nowMs: number,
  filterToSurface: boolean,
): SearchPools {
  const frecencyById = indexFrecencyEntries(frecencyEntries)
  const pageSwapOpts = { inPagesScope: parsed.effectiveScope === 'pages', hasSettingIntent: parsed.hasSettingIntent }

  const scoreList = (items: ReadonlyArray<OmniboxItem>, swapOpts: { inPagesScope: boolean; hasSettingIntent: boolean } | null): ScoredItem[] => {
    const out: ScoredItem[] = []
    items.forEach((raw, originalIdx) => {
      const item = swapOpts ? applyIntentSwap(raw, swapOpts) : raw
      const affinity = computeItemSurfaceAffinity(item, activeSurface)
      const match = scoreOmniboxItem(item, parsed, computeFrecencyBonus(frecencyById.get(item.id), nowMs), computeAffinityBonus(affinity), computeOpenTabBonus(item.workspaceTabMruRank))
      if (!match) return
      const subtitle = match.matchedModelName && input.formatMatchedModelSubtitle ? input.formatMatchedModelSubtitle(match.matchedModelName, item.subtitle) : item.subtitle
      out.push({
        item: { ...item, ...(subtitle !== undefined ? { subtitle } : {}), titleHighlights: match.titleHighlights, ...(match.subtitleHighlights ? { subtitleHighlights: match.subtitleHighlights } : {}) },
        score: match.score, tier: match.tier, isExactTopHit: match.isExactTopHit, affinity, affinityRank: affinityRank(affinity), originalIdx,
      })
    })
    return out.sort(compareScoredSync)
  }

  let activity = scoreList(deduplicateById(input.activityItems ?? []), null)
  let openTabs = scoreList(deduplicateById(input.openTabItems ?? []), null)
  let closedTabs = scoreList(deduplicateById(input.closedTabItems ?? []), null)
  let pages = scoreList(input.pageItems, pageSwapOpts)
  let commands = scoreList(deduplicateById([...input.contextItems, ...input.commandItems]), null)
  let conversations = scoreList(input.conversationItems, null)

  const canonicalPageKeys = collectTabKeys(pages)
  const canonicalConvKeys = collectTabKeys(conversations)
  let extraOpenPageTabs = openTabs.filter((e) => e.item.workspaceTabKey?.startsWith('screen:') && !canonicalPageKeys.has(e.item.workspaceTabKey))
  const extraPageKeys = collectTabKeys(extraOpenPageTabs)
  const isExtraTab = (e: ScoredItem) => !e.item.workspaceTabKey || (!canonicalPageKeys.has(e.item.workspaceTabKey) && !canonicalConvKeys.has(e.item.workspaceTabKey) && !extraPageKeys.has(e.item.workspaceTabKey))
  const extraNonCanonicalOpen = openTabs.filter(isExtraTab).length
  const extraNonCanonicalClosed = closedTabs.filter(isExtraTab).length

  let plugins = sortPluginHitsByAffinityAndScore(input.asyncPluginItems, activeSurface)
  let files = deduplicateById(input.asyncFileItems ?? [])
    .map((item, idx): ScoredItem | null => {
      const affinity = computeItemSurfaceAffinity(item, activeSurface)
      const fb = computeFrecencyBonus(frecencyById.get(item.id), nowMs)
      const ab = computeAffinityBonus(affinity)
      const match = scoreOmniboxItem(item, parsed, fb, ab, 0)
      if (!match && item.serverQuery !== parsed.searchText) return null
      return match
        ? { item: { ...item, titleHighlights: match.titleHighlights, ...(match.subtitleHighlights ? { subtitleHighlights: match.subtitleHighlights } : {}) }, score: match.score, tier: match.tier, isExactTopHit: match.isExactTopHit, affinity, affinityRank: affinityRank(affinity), originalIdx: idx }
        : { item, score: 520 + fb + ab, tier: 2, isExactTopHit: false, affinity, affinityRank: affinityRank(affinity), originalIdx: idx }
    })
    .filter((e): e is ScoredItem => e !== null)
    .sort(compareScoredSync)

  const matchedConvIds = new Set(conversations.map((e) => e.item.conv?.id).filter((id): id is number => id !== undefined))
  const seenMsgIds = new Set<string>()
  let messages: SearchPools['messages'] = []
  input.asyncMessageItems.forEach((item, idx) => {
    if (seenMsgIds.has(item.id)) return
    const navConv = item.intent.type === 'navigate' && item.intent.target.kind === 'conversation' ? item.intent : null
    if (parsed.exactConversationId !== null && (!navConv || (navConv.target.kind === 'conversation' && navConv.target.conversationId !== parsed.exactConversationId))) return
    if (navConv && navConv.target.kind === 'conversation' && !navConv.highlightEntryId && matchedConvIds.has(navConv.target.conversationId)) return
    seenMsgIds.add(item.id)
    const affinity = computeItemSurfaceAffinity(item, activeSurface)
    messages.push({ item, affinity, rank: affinityRank(affinity), idx })
  })
  messages.sort((a, b) => b.rank - a.rank || a.idx - b.idx)

  if (filterToSurface) {
    const keep = <T extends { affinity: OmniboxAffinityLevel }>(list: T[]) => list.filter((e) => e.affinity !== 'none')
    activity = keep(activity)
    openTabs = keep(openTabs)
    closedTabs = keep(closedTabs)
    pages = keep(pages)
    extraOpenPageTabs = keep(extraOpenPageTabs)
    commands = keep(commands)
    conversations = keep(conversations)
    plugins = keep(plugins)
    files = keep(files)
    messages = keep(messages)
  }

  const activeExtraPageKeys = collectTabKeys(extraOpenPageTabs)
  const pluginItems = plugins.map((e) => e.item)
  return {
    activity, openTabs, closedTabs, pages, extraOpenPageTabs, commands, conversations, plugins, files, messages,
    asyncPages: pluginItems.filter((i) => i.scope === 'pages' && (!i.workspaceTabKey || !activeExtraPageKeys.has(i.workspaceTabKey))),
    asyncCommands: pluginItems.filter((i) => i.scope === 'commands'),
    extraNonCanonicalOpen,
    extraNonCanonicalClosed,
  }
}

export function buildOmniboxView(input: BuildOmniboxViewInput): BuildOmniboxViewResult {
  const nowMs = input.nowMs ?? Date.now()
  const frecencyEntries = input.frecencyEntries ?? []
  const parsed = parseOmniboxQuery(input.query, input.scope)
  const activeSurface = input.activeSurface ?? input.activeSurfaceSpec?.surface
  const effectiveContextOnly = input.contextOnly === true && parsed.prefixMode === null && activeSurface !== undefined
  if (parsed.searchText === '') return buildEmptyStateView(input, parsed, activeSurface, effectiveContextOnly, frecencyEntries)

  const pools = buildSearchPools(input, parsed, activeSurface, frecencyEntries, nowMs, effectiveContextOnly)
  const syncOrder = resolveSectionOrder(input.activeSurfaceSpec?.sectionOrder, DEFAULT_SYNC_ORDER)
  const asyncOrder = resolveSectionOrder(input.activeSurfaceSpec?.sectionOrder, DEFAULT_ASYNC_ORDER)
  const syncLimit = input.expanded === true ? EXPANDED_SCOPE_SYNC_LIMIT : (effectiveContextOnly ? CONTEXT_ONLY_SYNC_LIMIT : DEDICATED_SCOPE_SYNC_LIMIT)
  const asyncLimit = input.expanded === true ? EXPANDED_SCOPE_ASYNC_LIMIT : (effectiveContextOnly ? CONTEXT_ONLY_ASYNC_LIMIT : DEDICATED_SCOPE_ASYNC_LIMIT)
  const overviewQuery = splitSearchTerms(parsed.searchText).join(' ').trim()
  const overviewAction: OmniboxSection['directoryAction'] = overviewQuery && parsed.exactConversationId === null && input.formatOverviewFilterLabel
    ? { label: input.formatOverviewFilterLabel(), target: { kind: 'overview', params: { q: overviewQuery } } }
    : undefined
  const activityOverviewAction = makeActivityOverviewAction(input, activeSurface)

  const pagesTotal = pools.pages.length + pools.extraOpenPageTabs.length + pools.asyncPages.length + pools.files.length
  const commandsTotal = pools.commands.length + pools.asyncCommands.length
  const conversationsTotal = pools.conversations.length + pools.messages.length
  const scopeCounts: OmniboxScopeCounts = {
    all: pagesTotal + commandsTotal + conversationsTotal + (effectiveContextOnly ? 0 : pools.extraNonCanonicalOpen + pools.extraNonCanonicalClosed),
    activity: pools.activity.length,
    tabs: pools.openTabs.length + pools.closedTabs.length,
    pages: pagesTotal,
    commands: commandsTotal,
    conversations: conversationsTotal,
  }

  const sections: OmniboxSection[] = []
  let hasMoreLocal = false
  const sortedPluginItems = pools.plugins.map((e) => e.item)
  const sortedFileItems = pools.files.map((e) => e.item)
  const sortedMessageItems = pools.messages.map((e) => e.item)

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
      pushSimpleSection(sections, 'surface-context', 'sync', visibleSync.map((e) => e.item), { decoration: buildSurfaceSectionDecoration(input, false) })

      const asyncPools = { resources: sortedPluginItems, files: sortedFileItems, messages: sortedMessageItems } as const
      for (const key of asyncOrder) {
        const available = asyncPools[key].filter((i) => !tracker.has(i))
        const visible = available.slice(0, asyncLimit)
        if (available.length > visible.length) hasMoreLocal = true
        pushSimpleSection(sections, key, 'async', visible)
      }
    } else {
      if (activeSurface !== undefined) {
        const surfTracker = new DedupTracker(tracker.ids, tracker.tabKeys)
        const candidates: Array<{ item: OmniboxItem; rank: 1 | 2; isAsync: boolean; tier: number; score: number; seq: number }> = []
        let seq = 0
        for (const list of [pools.openTabs, pools.pages, pools.commands, pools.conversations]) {
          for (const e of list) {
            if (e.affinity === 'none' || surfTracker.has(e.item)) continue
            if (activeSurface.kind === 'overview' && (e.item.kind === 'conversation' || e.item.conv !== undefined)) continue
            surfTracker.mark(e.item)
            candidates.push({ item: e.item, rank: e.affinityRank as 1 | 2, isAsync: false, tier: e.tier, score: e.score, seq: seq++ })
          }
        }
        for (const e of pools.plugins) {
          if (e.affinity === 'none' || surfTracker.has(e.item)) continue
          surfTracker.mark(e.item)
          candidates.push({ item: e.item, rank: e.rank as 1 | 2, isAsync: true, tier: 1, score: e.item.providerScore ?? 0, seq: seq++ })
        }
        for (const e of pools.files) {
          if (e.affinity === 'none' || surfTracker.has(e.item)) continue
          surfTracker.mark(e.item)
          candidates.push({ item: e.item, rank: e.affinityRank as 1 | 2, isAsync: true, tier: e.tier, score: e.score, seq: seq++ })
        }
        for (const e of pools.messages) {
          if (e.affinity !== 'primary' || surfTracker.has(e.item)) continue
          surfTracker.mark(e.item)
          candidates.push({ item: e.item, rank: 2, isAsync: true, tier: 1, score: 0, seq: seq++ })
        }
        candidates.sort((a, b) =>
          b.rank - a.rank
          || (a.isAsync !== b.isAsync ? (a.isAsync ? 1 : -1) : 0)
          || (!a.isAsync && !b.isAsync ? (a.tier - b.tier || b.score - a.score) : b.score - a.score)
          || a.seq - b.seq,
        )
        const surfaceSection = buildQuotaSection({
          key: 'surface-context', zone: 'sync', items: candidates.map((c) => c.item),
          quota: ALL_SCOPE_QUOTAS.surfaceContext, seenIds: tracker.ids, ...buildSurfaceSectionDecoration(input, true),
        })
        if (surfaceSection) {
          for (const i of surfaceSection.items) { const k = dedupTabKeyOf(i); if (k !== undefined) tracker.tabKeys.add(k) }
          sections.push(surfaceSection)
        }
      }

      pushTrackedQuotaSection(sections, { key: 'open-tabs', zone: 'sync', items: pools.openTabs.map((s) => s.item), quota: ALL_SCOPE_QUOTAS.openTabs, tracker, totalCountOverride: pools.openTabs.length, viewAllWhenTruncated: 'tabs' })
      const syncSpecs = {
        pages: { items: pools.pages, quota: ALL_SCOPE_QUOTAS.pages, total: pagesTotal },
        commands: { items: pools.commands, quota: ALL_SCOPE_QUOTAS.commands, total: commandsTotal },
        conversations: { items: pools.conversations, quota: ALL_SCOPE_QUOTAS.conversations, total: conversationsTotal },
      } as const
      for (const key of syncOrder) {
        pushTrackedQuotaSection(sections, { key, zone: 'sync', items: syncSpecs[key].items.map((s) => s.item), quota: syncSpecs[key].quota, tracker, totalCountOverride: syncSpecs[key].total, viewAllWhenTruncated: key })
      }
      pushTrackedQuotaSection(sections, { key: 'closed-tabs', zone: 'sync', items: pools.closedTabs.map((s) => s.item), quota: ALL_SCOPE_QUOTAS.closedTabs, tracker, totalCountOverride: pools.closedTabs.length, viewAllWhenTruncated: 'tabs' })

      const asyncSpecs = {
        resources: { items: sortedPluginItems, quota: ALL_SCOPE_QUOTAS.resources, viewAll: 'pages' as const },
        files: { items: sortedFileItems, quota: ALL_SCOPE_QUOTAS.files, viewAll: 'pages' as const },
        messages: { items: sortedMessageItems, quota: ALL_SCOPE_QUOTAS.messages, viewAll: 'conversations' as const },
      }
      for (const key of asyncOrder) {
        pushTrackedQuotaSection(sections, { key, zone: 'async', items: asyncSpecs[key].items, quota: asyncSpecs[key].quota, tracker, mutateSeen: false, viewAllWhenTruncated: asyncSpecs[key].viewAll })
      }
    }
  } else {
    hasMoreLocal = fillDedicatedScope(
      sections, parsed.effectiveScope,
      {
        activity: pools.activity.map((s) => s.item),
        openTabs: pools.openTabs.map((s) => s.item),
        closedTabs: pools.closedTabs.map((s) => s.item),
        pages: [...pools.extraOpenPageTabs, ...pools.pages].sort(compareScoredSync).map((s) => s.item),
        commands: pools.commands.map((s) => s.item),
        conversations: pools.conversations.map((s) => s.item),
        asyncPages: pools.asyncPages,
        asyncFiles: sortedFileItems,
        asyncCommands: pools.asyncCommands,
        messages: sortedMessageItems,
      },
      { syncLimit, asyncLimit, useSlicedTotalCount: effectiveContextOnly, overviewAction, activityOverviewAction, markAllDoneReadLabel: input.formatActivityMarkAllReadLabel?.() },
    )
  }

  return finalizeView(parsed, effectiveContextOnly, sections, scopeCounts, hasMoreLocal)
}

export function resolveSelectedIndex(rows: ReadonlyArray<{ readonly id: string }>, selectedId: string | null): number {
  if (rows.length === 0) return -1
  const idx = selectedId !== null ? rows.findIndex((row) => row.id === selectedId) : -1
  return idx !== -1 ? idx : 0
}
