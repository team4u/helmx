/**
 * Pure, zero-React / zero-DOM aggregation model for Global Activity Overview
 * (desktop `<WorkspaceActivityButton>` + `<OmniboxModal>` `activity` scope,
 * mobile `<TabSwitcherDialog>` Activity segment with shared inline preview,
 * mobile Tabs status dot, and Omnibox unopened plugin activity items).
 *
 * Single source of truth:
 * - Root conversation trees reuse `aggregateAttentionTrees` + `composeHonestTreeSummary`
 *   (honoring `ownedBy === 'helmx'` silence except `needs_attention`);
 * - Declarative plugin screen items reuse `resolveScreenActivityItems` +
 *   `collectExcludedScreenItemIds` (`ScreenSpec.activity` and `workspaceTabs.itemStatus`,
 *   strictly gated by `collectEnabledPluginIds` — zero plugin-ID hardcoding);
 * - Strict bucket ordering: `needs_attention` (`failed` > `blocked`) > `unread_done` (`done`)
 *   > `running` (`working` > `background`). Calm tones (`aborted` | `pending` | `idle`)
 *   are NEVER included.
 */
import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type LocalizedText,
  type Profile,
  type ScreenActivityMarkReadSpec,
  type ScreenSpec,
} from '@helmx/protocol/browser'
import { STATUS_LIGHT_PRIORITY, type HelmxIconName, type StatusLightTone } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import { isSameResolvedTarget, type QualifiedUiSpec, type ResolvedTarget } from '../lib/types.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { aggregateAttentionTrees, composeHonestTreeSummary } from './attention-model.js'
import {
  collectEnabledPluginIds,
  type ConversationBackgroundIndex,
} from './conversation-status-model.js'
import {
  collectExcludedScreenItemIds,
  collectScreenActivityDocs,
  resolveScreenActivityItems,
  type ScreenActivityDocRef,
} from './screen-status-model.js'
import {
  targetToWorkspaceTabKey,
  type ConversationTabStatus,
  type WorkspaceTabsControllerState,
} from './workspace-tabs-model.js'
import { buildStatusSearchAliases } from './workspace-tabs-omnibox.js'

export type GlobalActivityBucket = 'needs_attention' | 'unread_done' | 'running'
export type GlobalActivitySourceKind = 'conversation' | 'plugin'
export type ActiveActivityStatusTone = Exclude<StatusLightTone, 'aborted' | 'pending' | 'idle'>

export interface GlobalActivityItem {
  readonly id: string
  readonly sourceKind: GlobalActivitySourceKind
  readonly bucket: GlobalActivityBucket
  readonly statusTone: ActiveActivityStatusTone
  readonly statusLabel: string
  readonly title: string
  readonly icon: HelmxIconName
  readonly sourceLabel: string
  readonly detail?: string
  readonly metaText?: string
  readonly target: ResolvedTarget
  readonly tabKey: string
  readonly openTabKey: string | null
  readonly isViewed: boolean
  readonly updatedAt?: number
  readonly rootConversationId?: number
  readonly conversationId?: number
  readonly previewConversationId?: number
  readonly erroredConversationIds?: ReadonlyArray<number>
  readonly unreadConversationId?: number
  readonly pluginId?: string
  readonly screenId?: string
  readonly pluginItemId?: string
  readonly markRead?: ScreenActivityMarkReadSpec
}

export interface GlobalActivityGroup {
  readonly bucket: GlobalActivityBucket
  readonly label: string
  readonly items: ReadonlyArray<GlobalActivityItem>
}

export interface GlobalActivityCounts {
  readonly total: number
  readonly needsAttention: number
  readonly unreadDone: number
  readonly running: number
}

export interface GlobalActivitySummary {
  readonly items: ReadonlyArray<GlobalActivityItem>
  readonly groups: ReadonlyArray<GlobalActivityGroup>
  readonly counts: GlobalActivityCounts
  readonly highestTone: StatusLightTone | null
  readonly summaryText: string
  readonly unviewedTone: StatusLightTone | null
  readonly unviewedSummaryText: string
}

export interface BuildGlobalActivityInput {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  pluginDocs: Readonly<Record<string, unknown>>
  viewedConversationIds?: ReadonlySet<number>
  viewedScreenTargets?: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>>
  openTabKeys?: ReadonlySet<string>
  openTabTargetsByKey?: Readonly<Record<string, ResolvedTarget>>
  locale: HelmxLocale
  t: WebMessageTranslator
}

const DEFAULT_ASSISTANT_PROFILE_ID = 'assistant'
const DEFAULT_ASSISTANT_LABEL: LocalizedText = { en: 'Personal Assistant', 'zh-CN': '个人助理' }
const EMPTY_VIEWED_CONVS: ReadonlySet<number> = new Set()
const EMPTY_VIEWED_SCREENS: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>> = []
const EMPTY_OPEN_TABS: ReadonlySet<string> = new Set()
const BUCKET_ORDER: ReadonlyArray<GlobalActivityBucket> = ['needs_attention', 'unread_done', 'running']

/** Map a live `StatusLightTone` to its Global Activity bucket (`null` for calm tones). */
export function resolveActivityBucket(tone: StatusLightTone | null | undefined): GlobalActivityBucket | null {
  switch (tone) {
    case 'failed':
    case 'blocked':
      return 'needs_attention'
    case 'done':
      return 'unread_done'
    case 'working':
    case 'background':
      return 'running'
    default:
      return null
  }
}

function defaultStatusLabelForTone(tone: ActiveActivityStatusTone, t: WebMessageTranslator): string {
  switch (tone) {
    case 'failed':
      return t('shell.status.error')
    case 'blocked':
      return t('shell.status.blocked')
    case 'done':
      return t('shell.status.done')
    case 'working':
    case 'background':
      return t('shell.status.working')
  }
}

function bucketTitle(bucket: GlobalActivityBucket, t: WebMessageTranslator): string {
  switch (bucket) {
    case 'needs_attention':
      return t('shell.activity.bucketNeeds')
    case 'unread_done':
      return t('shell.activity.bucketDone')
    case 'running':
      return t('shell.activity.bucketRunning')
  }
}

function resolveProfileSourceLabel(
  profileId: string,
  profiles: ReadonlyArray<Profile>,
  locale: HelmxLocale,
): string {
  const profile = profiles.find((p) => p.id === profileId)
  if (
    profileId === DEFAULT_ASSISTANT_PROFILE_ID &&
    (profile?.name === undefined || profile.name === 'Personal Assistant')
  ) {
    return resolveLocalizedText(DEFAULT_ASSISTANT_LABEL, locale)
  }
  return profile?.name?.trim() || profileId
}

function composeBucketCountsSummary(
  counts: { needsAttention: number; unreadDone: number; running: number },
  t: WebMessageTranslator,
): string {
  const parts: string[] = []
  if (counts.needsAttention > 0) {
    parts.push(t('shell.attention.needsCount', { count: counts.needsAttention }))
  }
  if (counts.unreadDone > 0) {
    parts.push(t('shell.attention.unreadCount', { count: counts.unreadDone }))
  }
  if (counts.running > 0) {
    parts.push(t('shell.attention.runningCount', { count: counts.running }))
  }
  return parts.join(' · ')
}

function isConversationMemberActiveOrAttention(
  member: ConversationSummary,
  root: ConversationSummary,
  background: ConversationBackgroundIndex,
): boolean {
  if (member.status === 'error' || member.status === 'blocked' || member.pendingAskCount > 0) {
    return true
  }
  if (member.status === 'working' || background.get(member.id)?.active === true) {
    return true
  }
  if (member.id === root.id && root.status === 'done' && root.unread === true) {
    return true
  }
  return false
}

function resolveMatchingOpenTabKey(
  tabKey: string,
  target: ResolvedTarget,
  openTabKeys: ReadonlySet<string>,
  openTabTargetsByKey: Readonly<Record<string, ResolvedTarget>> | undefined,
): string | null {
  if (!openTabKeys.has(tabKey)) return null
  if (openTabTargetsByKey !== undefined && Object.hasOwn(openTabTargetsByKey, tabKey)) {
    return isSameResolvedTarget(openTabTargetsByKey[tabKey]!, target) ? tabKey : null
  }
  return tabKey
}

/** Collect unique public doc refs required to hydrate Global Activity across all enabled plugin screens. */
export function collectGlobalActivityDocRefs(
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>,
): ScreenActivityDocRef[] {
  const enabledPluginIds = collectEnabledPluginIds(plugins)
  const enabledScreens = screens.filter((screen) => enabledPluginIds.has(screen.pluginId))
  return collectScreenActivityDocs(enabledScreens)
}

/**
 * Pure aggregation of root conversation trees + declarative plugin screen activity items.
 */
export function buildGlobalActivitySummary(input: BuildGlobalActivityInput): GlobalActivitySummary {
  const {
    conversations,
    background,
    profiles,
    plugins,
    screens,
    pluginDocs,
    locale,
    t,
  } = input
  const viewedConversations = input.viewedConversationIds ?? EMPTY_VIEWED_CONVS
  const viewedScreens = input.viewedScreenTargets ?? EMPTY_VIEWED_SCREENS
  const openTabKeys = input.openTabKeys ?? EMPTY_OPEN_TABS
  const openTabTargetsByKey = input.openTabTargetsByKey

  const enabledPluginIds = collectEnabledPluginIds(plugins)
  const enabledScreens = screens.filter((screen) => enabledPluginIds.has(screen.pluginId))
  const screenByCoord = new Map<string, QualifiedUiSpec<ScreenSpec>>()
  for (const screen of enabledScreens) {
    screenByCoord.set(`${screen.pluginId}/${screen.spec.id}`, screen)
  }

  const items: GlobalActivityItem[] = []
  const existingConversationIds = new Set<number>(conversations.map((c) => c.id))

  // 1. Root conversation trees (strict parity with aggregateAttentionTrees + composeHonestTreeSummary)
  const trees = aggregateAttentionTrees({
    conversations,
    background,
    profiles,
    plugins,
    viewedConversationIds: viewedConversations,
  })

  for (const aggregate of trees) {
    if (aggregate.bucket === null) continue
    const { root, members } = aggregate
    // Honor `ownedBy === 'helmx'` silence unless `needs_attention`
    if (root.ownedBy === 'helmx' && aggregate.bucket !== 'needs_attention') continue

    const hasWorking = members.some((member) => member.status === 'working')
    const statusTone: ActiveActivityStatusTone =
      aggregate.bucket === 'needs_attention'
        ? aggregate.hasError
          ? 'failed'
          : 'blocked'
        : aggregate.bucket === 'unread_done'
          ? 'done'
          : hasWorking
            ? 'working'
            : 'background'

    const bucket = resolveActivityBucket(statusTone)
    if (bucket === null) continue

    let isViewed = true
    let maxUpdatedAt = root.updatedAt
    for (const member of members) {
      if (member.updatedAt > maxUpdatedAt) maxUpdatedAt = member.updatedAt
      if (isConversationMemberActiveOrAttention(member, root, background)) {
        if (!viewedConversations.has(member.id)) {
          isViewed = false
        }
      }
    }

    const detail = composeHonestTreeSummary({
      representative: aggregate.representative,
      backgroundActive: aggregate.backgroundActive,
      backgroundSummary: aggregate.backgroundSummary,
      activeDescendantCount: aggregate.activeDescendantCount,
      root,
      t,
    })

    const target: ResolvedTarget = { kind: 'conversation', conversationId: aggregate.targetConversationId }
    const tabKey = targetToWorkspaceTabKey(target, enabledScreens)
    const openTabKey = resolveMatchingOpenTabKey(tabKey, target, openTabKeys, openTabTargetsByKey)
    const title = root.title.trim() || t('shell.conversationFallback', { id: root.id })
    const erroredConversationIds = aggregate.hasError
      ? members.filter((member) => member.status === 'error').map((member) => member.id)
      : []
    const previewConversationId =
      aggregate.hasError && !aggregate.hasWaiting
        ? aggregate.representative.id
        : aggregate.targetConversationId

    items.push({
      id: `conv:${root.id}`,
      sourceKind: 'conversation',
      bucket,
      statusTone,
      statusLabel: defaultStatusLabelForTone(statusTone, t),
      title,
      icon: 'message-square',
      sourceLabel: resolveProfileSourceLabel(root.profileId, profiles, locale),
      ...(detail !== '' ? { detail } : {}),
      metaText: `#${root.id}`,
      target,
      tabKey,
      openTabKey,
      isViewed,
      updatedAt: maxUpdatedAt,
      rootConversationId: root.id,
      conversationId: aggregate.targetConversationId,
      previewConversationId,
      ...(erroredConversationIds.length > 0 ? { erroredConversationIds } : {}),
      ...(bucket === 'unread_done' ? { unreadConversationId: root.id } : {}),
    })
  }

  // 2. Declarative plugin screen activity items (enabled plugins only)
  const excludedByCoord = new Map<string, { wholeScreenViewed: boolean; excludedItemIds: Set<string> }>()
  const rawPluginItems = resolveScreenActivityItems({
    screens: enabledScreens,
    pluginDocs,
    locale,
  })

  for (const pluginItem of rawPluginItems) {
    // Defensive dedup against conversation-bound entries
    if (pluginItem.conversationId !== undefined && existingConversationIds.has(pluginItem.conversationId)) {
      continue
    }

    const bucket = resolveActivityBucket(pluginItem.statusTone)
    if (bucket === null) continue

    const coord = `${pluginItem.pluginId}/${pluginItem.screenId}`
    let viewedInfo = excludedByCoord.get(coord)
    if (viewedInfo === undefined) {
      viewedInfo = collectExcludedScreenItemIds(
        pluginItem.pluginId,
        pluginItem.screenId,
        pluginItem.source,
        viewedScreens,
      )
      excludedByCoord.set(coord, viewedInfo)
    }

    const isViewed =
      pluginItem.source.itemParam !== undefined
        ? viewedInfo.excludedItemIds.has(pluginItem.itemId)
        : viewedInfo.wholeScreenViewed

    // Optimistic read: omit unread_done once the user is actively viewing the item
    if (bucket === 'unread_done' && isViewed) continue

    const screenEntry = screenByCoord.get(coord)
    const icon = (
      pluginItem.icon ??
      screenEntry?.spec.workspaceTabs?.itemIcon?.trim() ??
      screenEntry?.spec.icon?.trim() ??
      'layout-grid'
    ) as HelmxIconName

    const tabKey = targetToWorkspaceTabKey(pluginItem.target, enabledScreens)
    const openTabKey = resolveMatchingOpenTabKey(tabKey, pluginItem.target, openTabKeys, openTabTargetsByKey)
    const declaredMarkRead = pluginItem.source.markRead
    const eligibleMarkReadTones = declaredMarkRead?.tones ?? ['done']
    const markRead =
      declaredMarkRead !== undefined &&
      (pluginItem.statusTone === 'done' || pluginItem.statusTone === 'failed') &&
      eligibleMarkReadTones.includes(pluginItem.statusTone)
        ? declaredMarkRead
        : undefined

    items.push({
      id: `plugin:${pluginItem.pluginId}/${pluginItem.screenId}:${pluginItem.itemId}`,
      sourceKind: 'plugin',
      bucket,
      statusTone: pluginItem.statusTone,
      statusLabel: pluginItem.statusLabel ?? defaultStatusLabelForTone(pluginItem.statusTone, t),
      title: pluginItem.title,
      icon,
      sourceLabel: pluginItem.screenLabel,
      ...(pluginItem.subtitle !== undefined ? { detail: pluginItem.subtitle } : {}),
      target: pluginItem.target,
      tabKey,
      openTabKey,
      isViewed,
      pluginId: pluginItem.pluginId,
      screenId: pluginItem.screenId,
      pluginItemId: pluginItem.itemId,
      ...(markRead !== undefined ? { markRead } : {}),
    })
  }

  // 3. Deterministic sort: tone priority DESC -> updatedAt DESC -> id ASC
  items.sort((a, b) => {
    const toneDiff = (STATUS_LIGHT_PRIORITY[b.statusTone] ?? 0) - (STATUS_LIGHT_PRIORITY[a.statusTone] ?? 0)
    if (toneDiff !== 0) return toneDiff
    const timeDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    if (timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })

  // 4. Group in strict bucket order & derive counts / tones / summaries
  const byBucket = new Map<GlobalActivityBucket, GlobalActivityItem[]>([
    ['needs_attention', []],
    ['unread_done', []],
    ['running', []],
  ])
  const unviewedCounts = { needsAttention: 0, unreadDone: 0, running: 0 }
  let unviewedTone: StatusLightTone | null = null
  let unviewedToneRank = 0

  for (const item of items) {
    byBucket.get(item.bucket)!.push(item)
    if (!item.isViewed) {
      if (item.bucket === 'needs_attention') unviewedCounts.needsAttention += 1
      else if (item.bucket === 'unread_done') unviewedCounts.unreadDone += 1
      else unviewedCounts.running += 1
      const rank = STATUS_LIGHT_PRIORITY[item.statusTone] ?? 0
      if (rank > unviewedToneRank) {
        unviewedToneRank = rank
        unviewedTone = item.statusTone
      }
    }
  }

  const groups: GlobalActivityGroup[] = []
  for (const bucket of BUCKET_ORDER) {
    const bucketItems = byBucket.get(bucket)!
    if (bucketItems.length === 0) continue
    groups.push({
      bucket,
      label: bucketTitle(bucket, t),
      items: bucketItems,
    })
  }

  const counts: GlobalActivityCounts = {
    total: items.length,
    needsAttention: byBucket.get('needs_attention')!.length,
    unreadDone: byBucket.get('unread_done')!.length,
    running: byBucket.get('running')!.length,
  }

  const highestTone: StatusLightTone | null = items.length > 0 ? items[0]!.statusTone : null
  const summaryText = composeBucketCountsSummary(counts, t)
  const unviewedSummaryText = composeBucketCountsSummary(unviewedCounts, t)

  return {
    items,
    groups,
    counts,
    highestTone,
    summaryText,
    unviewedTone,
    unviewedSummaryText,
  }
}

/**
 * Decide whether clicking a Global Activity item should activate an existing
 * workspace tab (preserving live state) or navigate via `openTarget` (critical
 * for single-page screens whose `sp.*` deep-link params differ from the tab's
 * stored target, or when opening in right split).
 */
export function resolveActivityItemNavigationAction(
  item: Pick<GlobalActivityItem, 'openTabKey' | 'target'>,
  workspaceTabs: Pick<WorkspaceTabsControllerState, 'targetByKey'>,
  options?: { split?: boolean },
): { kind: 'open-split'; target: ResolvedTarget } | { kind: 'activate-tab'; tabKey: string } | { kind: 'open-target'; target: ResolvedTarget } {
  if (options?.split === true) {
    return { kind: 'open-split', target: item.target }
  }
  if (
    item.openTabKey !== null &&
    Object.hasOwn(workspaceTabs.targetByKey, item.openTabKey) &&
    isSameResolvedTarget(workspaceTabs.targetByKey[item.openTabKey]!, item.target)
  ) {
    return { kind: 'activate-tab', tabKey: item.openTabKey }
  }
  return { kind: 'open-target', target: item.target }
}

/**
 * Combine background open-tab status light and unviewed global activity signal
 * by `STATUS_LIGHT_PRIORITY` for the Mobile Tabs button corner `<StatusLight>`.
 */
export function resolveTabsButtonStatusLight(
  backgroundTabsStatus: ConversationTabStatus | null,
  activitySummary: Pick<GlobalActivitySummary, 'unviewedTone' | 'unviewedSummaryText'> | null | undefined,
): ConversationTabStatus | null {
  const bgTone = backgroundTabsStatus?.statusTone
  const bgRank = bgTone !== undefined ? (STATUS_LIGHT_PRIORITY[bgTone] ?? 0) : 0
  const actTone = activitySummary?.unviewedTone ?? null
  const actRank = actTone !== null ? (STATUS_LIGHT_PRIORITY[actTone] ?? 0) : 0

  if (bgRank <= 0 && actRank <= 0) return null
  if (actRank > bgRank && actTone !== null) {
    const label = activitySummary?.unviewedSummaryText?.trim() || undefined
    return {
      statusTone: actTone,
      ...(label !== undefined ? { statusLabel: label } : {}),
    }
  }
  if (bgTone !== undefined) {
    const label =
      backgroundTabsStatus?.statusLabel?.trim() ||
      activitySummary?.unviewedSummaryText?.trim() ||
      undefined
    return {
      statusTone: bgTone,
      ...(label !== undefined ? { statusLabel: label } : {}),
    }
  }
  return null
}

/**
 * Emit 0ms searchable Omnibox items for **unopened** plugin activity items
 * (`sourceKind === 'plugin'` and `openTabKey === null`) into the `pages` scope.
 * Open tabs are already represented by `buildWorkspaceOpenTabItems` and deduplicated
 * by `workspaceTabKey` in `ranker.ts`.
 */
export function buildGlobalActivityOmniboxItems(
  summary: GlobalActivitySummary | undefined,
): OmniboxItem[] {
  if (summary === undefined || summary.items.length === 0) return []
  const out: OmniboxItem[] = []
  for (const item of summary.items) {
    if (item.sourceKind !== 'plugin' || item.openTabKey !== null) continue
    const subtitleDetail = item.detail?.trim() || item.statusLabel
    const subtitle = subtitleDetail !== '' ? `${item.sourceLabel} · ${subtitleDetail}` : item.sourceLabel
    const hasUniqueTabKey =
      item.tabKey.includes('?') ||
      (item.target.kind === 'screen' &&
        (item.target.params === undefined || Object.keys(item.target.params).length === 0))
    out.push({
      id: `activity:${item.id}`,
      kind: 'resource',
      scope: 'pages',
      group: 'pages',
      title: item.title,
      breadcrumb: [item.sourceLabel],
      subtitle,
      icon: item.icon,
      ...(hasUniqueTabKey ? { workspaceTabKey: item.tabKey } : {}),
      workspaceTabStatusTone: item.statusTone,
      workspaceTabStatusLabel: item.statusLabel,
      affinity: {
        surfaces: ['screen'],
        ...(item.pluginId !== undefined ? { pluginId: item.pluginId } : {}),
        ...(item.screenId !== undefined ? { screenId: item.screenId } : {}),
      },
      searchTerms: {
        primary: dedupeStrings([item.title]),
        breadcrumb: dedupeStrings([item.sourceLabel]),
        aliases: dedupeStrings([
          ...buildStatusSearchAliases(item.statusTone, false, false, item.statusLabel),
          item.detail,
          item.pluginId,
          item.screenId,
          item.pluginId !== undefined && item.screenId !== undefined
            ? `${item.pluginId}/${item.screenId}`
            : undefined,
        ]),
      },
      intent: {
        type: 'navigate',
        target: item.target,
      },
    })
  }
  return out
}

function activityBucketToOmniboxGroup(bucket: GlobalActivityBucket): 'activity-needs' | 'activity-done' | 'activity-running' {
  switch (bucket) {
    case 'needs_attention':
      return 'activity-needs'
    case 'unread_done':
      return 'activity-done'
    case 'running':
      return 'activity-running'
  }
}

/**
 * Convert a single `GlobalActivityItem` into a rich `OmniboxItem` for the
 * `activity` Omnibox scope and shared mobile inline `<OmniboxItemPreview>`.
 *
 * Preserves exact `resolveActivityItemNavigationAction` semantics (activate
 * matching open tab, update deep-link `sp.*` params on navigate, and allow
 * right split via `splitTarget`) plus tree-aware conversation & plugin metadata.
 */
export function buildActivityScopeOmniboxItem(
  item: GlobalActivityItem,
  ctx: {
    conversations: ReadonlyArray<ConversationSummary>
    workspaceTabs: Pick<WorkspaceTabsControllerState, 'strip' | 'targetByKey'>
    t: WebMessageTranslator
  },
): OmniboxItem {
  const focusedConvId = item.previewConversationId ?? item.conversationId
  const targetConv =
    focusedConvId !== undefined
      ? ctx.conversations.find((c) => c.id === focusedConvId)
      : undefined
  const rootConv =
    targetConv === undefined && item.rootConversationId !== undefined
      ? ctx.conversations.find((c) => c.id === item.rootConversationId)
      : undefined
  const conv = targetConv ?? rootConv

  const openTab =
    item.openTabKey !== null
      ? ctx.workspaceTabs.strip.tabs.find((tab) => tab.key === item.openTabKey)
      : undefined
  const isActiveTab = item.openTabKey !== null && item.openTabKey === ctx.workspaceTabs.strip.activeKey
  const isClosableTab = openTab !== undefined && openTab.fixed !== true

  const navAction = resolveActivityItemNavigationAction(item, ctx.workspaceTabs)
  const intent: OmniboxItem['intent'] =
    navAction.kind === 'activate-tab'
      ? {
          type: 'activate-tab',
          tabKey: navAction.tabKey,
          splitTarget: item.target,
        }
      : {
          type: 'navigate',
          target: item.target,
        }

  const subtitle =
    item.detail !== undefined && item.detail.trim() !== ''
      ? item.detail.trim()
      : item.statusLabel

  return {
    id: `activity-scope:${item.id}`,
    kind: item.sourceKind === 'conversation' ? 'conversation' : 'resource',
    scope: 'activity',
    group: activityBucketToOmniboxGroup(item.bucket),
    title: item.title,
    breadcrumb: [item.sourceLabel],
    ...(subtitle !== '' ? { subtitle } : {}),
    ...(item.metaText !== undefined ? { metaText: item.metaText } : {}),
    icon: item.icon,
    ...(item.openTabKey !== null
      ? {
          statusBadge: {
            label: isActiveTab ? ctx.t('modals.omnibox.status.current') : ctx.t('shell.activity.openCue'),
            tone: isActiveTab ? ('accent' as const) : ('neutral' as const),
          },
          workspaceTabKey: item.openTabKey,
          ...(isActiveTab ? { workspaceTabActive: true } : {}),
          ...(isClosableTab ? { workspaceTabClosable: true } : {}),
        }
      : {}),
    workspaceTabStatusTone: item.statusTone,
    workspaceTabStatusLabel: item.statusLabel,
    ...(conv !== undefined ? { conv } : {}),
    activity: {
      bucket: item.bucket,
      sourceKind: item.sourceKind,
      statusTone: item.statusTone,
      statusLabel: item.statusLabel,
      sourceLabel: item.sourceLabel,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
      ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
      openTabKey: item.openTabKey,
      ...(item.rootConversationId !== undefined ? { rootConversationId: item.rootConversationId } : {}),
      ...(item.rootConversationId !== undefined ? { rootTitle: item.title } : {}),
      ...(item.conversationId !== undefined ? { targetConversationId: item.conversationId } : {}),
      ...(item.previewConversationId !== undefined ? { previewConversationId: item.previewConversationId } : {}),
      ...(item.erroredConversationIds !== undefined ? { erroredConversationIds: item.erroredConversationIds } : {}),
      ...(item.unreadConversationId !== undefined ? { unreadConversationId: item.unreadConversationId } : {}),
      ...(item.pluginId !== undefined ? { pluginId: item.pluginId } : {}),
      ...(item.pluginItemId !== undefined ? { pluginItemId: item.pluginItemId } : {}),
      ...(item.markRead !== undefined ? { markRead: item.markRead } : {}),
    },
    affinity:
      item.sourceKind === 'conversation'
        ? {
            surfaces: ['conversation', 'overview'],
            ...(item.conversationId !== undefined ? { conversationId: item.conversationId } : {}),
            ...(conv?.profileId !== undefined ? { profileId: conv.profileId } : {}),
          }
        : {
            surfaces: ['screen'],
            ...(item.pluginId !== undefined ? { pluginId: item.pluginId } : {}),
            ...(item.screenId !== undefined ? { screenId: item.screenId } : {}),
          },
    searchTerms: {
      primary: dedupeStrings([item.title]),
      breadcrumb: dedupeStrings([item.sourceLabel]),
      aliases: dedupeStrings([
        ...buildStatusSearchAliases(item.statusTone, false, false, item.statusLabel),
        item.detail,
        item.metaText,
        item.pluginId,
        item.screenId,
        item.pluginId !== undefined && item.screenId !== undefined
          ? `${item.pluginId}/${item.screenId}`
          : undefined,
        conv?.profileId,
        conv?.cwd,
      ]),
    },
    intent,
  }
}

/** Build ordered 0ms Omnibox items for the dedicated `activity` scope. */
export function buildGlobalActivityScopeItems(
  summary: GlobalActivitySummary | undefined,
  ctx: {
    conversations: ReadonlyArray<ConversationSummary>
    workspaceTabs: Pick<WorkspaceTabsControllerState, 'strip' | 'targetByKey'>
    t: WebMessageTranslator
  },
): OmniboxItem[] {
  if (summary === undefined || summary.items.length === 0) return []
  return summary.items.map((item) => buildActivityScopeOmniboxItem(item, ctx))
}
