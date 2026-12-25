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
import { conversationIndex } from '../lib/conversation-index.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import { isSameResolvedTarget, type QualifiedUiSpec, type ResolvedTarget } from '../lib/types.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { collectAttentionTrees, composeHonestTreeSummary, resolveViewedAttentionBucket, type AttentionTreeAggregate } from './attention-model.js'
import { collectEnabledPluginIds, type ConversationBackgroundIndex } from './conversation-status-model.js'
import { collectExcludedScreenItemIds, collectScreenActivityDocs, resolveScreenActivityItems, type ScreenActivityDocRef } from './screen-status-model.js'
import { targetToWorkspaceTabKey, type ConversationTabStatus, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'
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

const DEFAULT_ASSISTANT_LABEL: LocalizedText = { en: 'Personal Assistant', 'zh-CN': '个人助理' }
const EMPTY_VIEWED_CONVS: ReadonlySet<number> = new Set()
const EMPTY_VIEWED_SCREENS: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>> = []
const EMPTY_OPEN_TABS: ReadonlySet<string> = new Set()
const BUCKET_ORDER: ReadonlyArray<GlobalActivityBucket> = ['needs_attention', 'unread_done', 'running']
const TONE_LABEL_KEY: Record<ActiveActivityStatusTone, 'status.error' | 'status.awaitingConfirmation' | 'status.completed' | 'status.running'> = {
  failed: 'status.error',
  blocked: 'status.awaitingConfirmation',
  done: 'status.completed',
  working: 'status.running',
  background: 'status.running',
}
const BUCKET_META: Record<GlobalActivityBucket, { labelKey: 'status.needsAttention' | 'shell.activity.bucketDone' | 'shell.activity.bucketRunning'; omniboxGroup: 'activity-needs' | 'activity-done' | 'activity-running' }> = {
  needs_attention: { labelKey: 'status.needsAttention', omniboxGroup: 'activity-needs' },
  unread_done: { labelKey: 'shell.activity.bucketDone', omniboxGroup: 'activity-done' },
  running: { labelKey: 'shell.activity.bucketRunning', omniboxGroup: 'activity-running' },
}

export function resolveActivityBucket(tone: StatusLightTone | null | undefined): GlobalActivityBucket | null {
  if (tone === 'failed' || tone === 'blocked') return 'needs_attention'
  if (tone === 'done') return 'unread_done'
  if (tone === 'working' || tone === 'background') return 'running'
  return null
}

function resolveProfileSourceLabel(profileId: string, profiles: ReadonlyArray<Profile>, locale: HelmxLocale): string {
  const profile = profiles.find((p) => p.id === profileId)
  if (profileId === 'assistant' && (!profile?.name || profile.name === 'Personal Assistant')) return resolveLocalizedText(DEFAULT_ASSISTANT_LABEL, locale)
  return profile?.name?.trim() || profileId
}

const composeCountsSummary = (c: { needsAttention: number; unreadDone: number; running: number }, t: WebMessageTranslator): string =>
  [
    c.needsAttention > 0 ? t('shell.attention.needsCount', { count: c.needsAttention }) : '',
    c.unreadDone > 0 ? t('shell.attention.unreadCount', { count: c.unreadDone }) : '',
    c.running > 0 ? t('shell.attention.runningCount', { count: c.running }) : '',
  ]
    .filter(Boolean)
    .join(' · ')

function resolveMatchingOpenTabKey(
  tabKey: string,
  target: ResolvedTarget,
  openTabKeys: ReadonlySet<string>,
  openTabTargetsByKey: Readonly<Record<string, ResolvedTarget>> | undefined,
): string | null {
  if (!openTabKeys.has(tabKey)) return null
  return openTabTargetsByKey && Object.hasOwn(openTabTargetsByKey, tabKey)
    ? isSameResolvedTarget(openTabTargetsByKey[tabKey]!, target) ? tabKey : null
    : tabKey
}

export function collectGlobalActivityDocRefs(
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>,
): ScreenActivityDocRef[] {
  const enabled = collectEnabledPluginIds(plugins)
  return collectScreenActivityDocs(screens.filter((s) => enabled.has(s.pluginId)))
}

export function buildGlobalActivitySummary(
  input: BuildGlobalActivityInput, attentionTrees: ReadonlyArray<AttentionTreeAggregate> = collectAttentionTrees(input),
): GlobalActivitySummary {
  const { conversations, background, profiles, plugins, screens, pluginDocs, locale, t } = input
  const viewedConvs = input.viewedConversationIds ?? EMPTY_VIEWED_CONVS
  const viewedScreens = input.viewedScreenTargets ?? EMPTY_VIEWED_SCREENS
  const openTabKeys = input.openTabKeys ?? EMPTY_OPEN_TABS
  const enabledIds = collectEnabledPluginIds(plugins)
  const enabledScreens = screens.filter((s) => enabledIds.has(s.pluginId))
  const screenByCoord = new Map(enabledScreens.map((s) => [`${s.pluginId}/${s.spec.id}`, s] as const))
  const existingConvIds = new Set(conversations.map((c) => c.id))
  const items: GlobalActivityItem[] = []

  for (const agg of attentionTrees) {
    const attentionBucket = resolveViewedAttentionBucket(agg, viewedConvs)
    if (attentionBucket === null) continue
    const { root, members } = agg
    if (root.ownedBy === 'helmx' && attentionBucket !== 'needs_attention') continue
    const statusTone: ActiveActivityStatusTone =
      attentionBucket === 'needs_attention'
        ? agg.hasError ? 'failed' : 'blocked'
        : attentionBucket === 'unread_done'
          ? 'done'
          : members.some((m) => m.status === 'working') ? 'working' : 'background'
    const bucket = resolveActivityBucket(statusTone)
    if (!bucket) continue

    let isViewed = true
    let maxUpdatedAt = root.updatedAt
    for (const m of members) {
      if (m.updatedAt > maxUpdatedAt) maxUpdatedAt = m.updatedAt
      const activeOrAttn = m.status === 'error' || m.status === 'blocked' || m.pendingAskCount > 0 || m.status === 'working' || background.get(m.id)?.active === true || (m.id === root.id && root.status === 'done' && root.unread === true)
      if (activeOrAttn && !viewedConvs.has(m.id)) isViewed = false
    }
    const detail = composeHonestTreeSummary({ representative: agg.representative, backgroundActive: agg.backgroundActive, backgroundSummary: agg.backgroundSummary, activeDescendantCount: agg.activeDescendantCount, root, t })
    const target: ResolvedTarget = { kind: 'conversation', conversationId: agg.targetConversationId }
    const tabKey = targetToWorkspaceTabKey(target, enabledScreens)
    const erroredIds = agg.hasError ? members.filter((m) => m.status === 'error').map((m) => m.id) : []
    items.push({
      id: `conv:${root.id}`,
      sourceKind: 'conversation',
      bucket,
      statusTone,
      statusLabel: t(TONE_LABEL_KEY[statusTone]),
      title: root.title.trim() || t('conv.labelWithId', { id: root.id }),
      icon: 'message-square',
      sourceLabel: resolveProfileSourceLabel(root.profileId, profiles, locale),
      ...(detail ? { detail } : {}),
      metaText: `#${root.id}`,
      target,
      tabKey,
      openTabKey: resolveMatchingOpenTabKey(tabKey, target, openTabKeys, input.openTabTargetsByKey),
      isViewed,
      updatedAt: maxUpdatedAt,
      rootConversationId: root.id,
      conversationId: agg.targetConversationId,
      previewConversationId: agg.hasError && !agg.hasWaiting ? agg.representative.id : agg.targetConversationId,
      ...(erroredIds.length > 0 ? { erroredConversationIds: erroredIds } : {}),
      ...(bucket === 'unread_done' ? { unreadConversationId: root.id } : {}),
    })
  }

  const excludedByCoord = new Map<string, { wholeScreenViewed: boolean; excludedItemIds: Set<string> }>()
  for (const pi of resolveScreenActivityItems({ screens: enabledScreens, pluginDocs, locale })) {
    if (pi.conversationId !== undefined && existingConvIds.has(pi.conversationId)) continue
    const bucket = resolveActivityBucket(pi.statusTone)
    if (!bucket) continue
    const coord = `${pi.pluginId}/${pi.screenId}` as const
    let viewedInfo = excludedByCoord.get(coord)
    if (!viewedInfo) {
      viewedInfo = collectExcludedScreenItemIds(pi.pluginId, pi.screenId, pi.source, viewedScreens)
      excludedByCoord.set(coord, viewedInfo)
    }
    const isViewed = pi.source.itemParam ? viewedInfo.excludedItemIds.has(pi.itemId) : viewedInfo.wholeScreenViewed
    if (bucket === 'unread_done' && isViewed) continue
    const screenEntry = screenByCoord.get(coord)
    const tabKey = targetToWorkspaceTabKey(pi.target, enabledScreens)
    const mr = pi.source.markRead
    const markRead = mr && (pi.statusTone === 'done' || pi.statusTone === 'failed') && (mr.tones ?? ['done']).includes(pi.statusTone) ? mr : undefined
    items.push({
      id: `plugin:${coord}:${pi.itemId}`,
      sourceKind: 'plugin',
      bucket,
      statusTone: pi.statusTone,
      statusLabel: pi.statusLabel ?? t(TONE_LABEL_KEY[pi.statusTone]),
      title: pi.title,
      icon: (pi.icon ?? screenEntry?.spec.workspaceTabs?.itemIcon?.trim() ?? screenEntry?.spec.icon?.trim() ?? 'layout-grid') as HelmxIconName,
      sourceLabel: pi.screenLabel,
      ...(pi.subtitle ? { detail: pi.subtitle } : {}),
      target: pi.target,
      tabKey,
      openTabKey: resolveMatchingOpenTabKey(tabKey, pi.target, openTabKeys, input.openTabTargetsByKey),
      isViewed,
      pluginId: pi.pluginId,
      screenId: pi.screenId,
      pluginItemId: pi.itemId,
      ...(markRead ? { markRead } : {}),
    })
  }

  items.sort((a, b) => (STATUS_LIGHT_PRIORITY[b.statusTone] ?? 0) - (STATUS_LIGHT_PRIORITY[a.statusTone] ?? 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id))

  const byBucket: Record<GlobalActivityBucket, GlobalActivityItem[]> = { needs_attention: [], unread_done: [], running: [] }
  const unviewed = { needsAttention: 0, unreadDone: 0, running: 0 }
  let unviewedTone: StatusLightTone | null = null
  let unviewedRank = 0
  for (const item of items) {
    byBucket[item.bucket].push(item)
    if (!item.isViewed) {
      if (item.bucket === 'needs_attention') unviewed.needsAttention += 1
      else if (item.bucket === 'unread_done') unviewed.unreadDone += 1
      else unviewed.running += 1
      const r = STATUS_LIGHT_PRIORITY[item.statusTone] ?? 0
      if (r > unviewedRank) { unviewedRank = r; unviewedTone = item.statusTone }
    }
  }
  const groups: GlobalActivityGroup[] = BUCKET_ORDER.filter((b) => byBucket[b].length > 0).map((b) => ({ bucket: b, label: t(BUCKET_META[b].labelKey), items: byBucket[b] }))
  const counts: GlobalActivityCounts = { total: items.length, needsAttention: byBucket.needs_attention.length, unreadDone: byBucket.unread_done.length, running: byBucket.running.length }
  return {
    items,
    groups,
    counts,
    highestTone: items[0]?.statusTone ?? null,
    summaryText: composeCountsSummary(counts, t),
    unviewedTone,
    unviewedSummaryText: composeCountsSummary(unviewed, t),
  }
}

export function resolveActivityItemNavigationAction(
  item: Pick<GlobalActivityItem, 'openTabKey' | 'target'>,
  workspaceTabs: Pick<WorkspaceTabsControllerState, 'targetByKey'>,
  options?: { split?: boolean },
): { kind: 'open-split'; target: ResolvedTarget } | { kind: 'activate-tab'; tabKey: string } | { kind: 'open-target'; target: ResolvedTarget } {
  if (options?.split) return { kind: 'open-split', target: item.target }
  if (item.openTabKey && Object.hasOwn(workspaceTabs.targetByKey, item.openTabKey) && isSameResolvedTarget(workspaceTabs.targetByKey[item.openTabKey]!, item.target)) {
    return { kind: 'activate-tab', tabKey: item.openTabKey }
  }
  return { kind: 'open-target', target: item.target }
}

export function resolveTabsButtonStatusLight(
  bg: ConversationTabStatus | null,
  activity: Pick<GlobalActivitySummary, 'unviewedTone' | 'unviewedSummaryText'> | null | undefined,
): ConversationTabStatus | null {
  const bgRank = bg?.statusTone ? (STATUS_LIGHT_PRIORITY[bg.statusTone] ?? 0) : 0
  const actTone = activity?.unviewedTone ?? null
  const actRank = actTone ? (STATUS_LIGHT_PRIORITY[actTone] ?? 0) : 0
  if (bgRank <= 0 && actRank <= 0) return null
  if (actRank > bgRank && actTone) {
    const lbl = activity?.unviewedSummaryText?.trim()
    return { statusTone: actTone, ...(lbl ? { statusLabel: lbl } : {}) }
  }
  if (bg?.statusTone) {
    const lbl = bg.statusLabel?.trim() || activity?.unviewedSummaryText?.trim()
    return { statusTone: bg.statusTone, ...(lbl ? { statusLabel: lbl } : {}) }
  }
  return null
}

export function buildGlobalActivityOmniboxItems(summary: GlobalActivitySummary | undefined): OmniboxItem[] {
  if (!summary?.items.length) return []
  const out: OmniboxItem[] = []
  for (const item of summary.items) {
    if (item.sourceKind !== 'plugin' || item.openTabKey !== null) continue
    const detail = item.detail?.trim() || item.statusLabel
    const hasUniqueTabKey = item.tabKey.includes('?') || (item.target.kind === 'screen' && (!item.target.params || Object.keys(item.target.params).length === 0))
    out.push({
      id: `activity:${item.id}`,
      kind: 'resource',
      scope: 'pages',
      group: 'pages',
      title: item.title,
      breadcrumb: [item.sourceLabel],
      subtitle: detail ? `${item.sourceLabel} · ${detail}` : item.sourceLabel,
      icon: item.icon,
      ...(hasUniqueTabKey ? { workspaceTabKey: item.tabKey } : {}),
      workspaceTabStatusTone: item.statusTone,
      workspaceTabStatusLabel: item.statusLabel,
      affinity: { surfaces: ['screen'], ...(item.pluginId ? { pluginId: item.pluginId } : {}), ...(item.screenId ? { screenId: item.screenId } : {}) },
      searchTerms: {
        primary: dedupeStrings([item.title]),
        breadcrumb: dedupeStrings([item.sourceLabel]),
        aliases: dedupeStrings([
          ...buildStatusSearchAliases(item.statusTone, false, false, item.statusLabel),
          item.detail, item.pluginId, item.screenId,
          item.pluginId && item.screenId ? `${item.pluginId}/${item.screenId}` : undefined,
        ]),
      },
      intent: { type: 'navigate', target: item.target },
    })
  }
  return out
}

export function buildActivityScopeOmniboxItem(
  item: GlobalActivityItem,
  ctx: { conversations: ReadonlyArray<ConversationSummary>; workspaceTabs: Pick<WorkspaceTabsControllerState, 'strip' | 'targetByKey'>; t: WebMessageTranslator },
): OmniboxItem {
  const byId = conversationIndex(ctx.conversations)
  const focusedId = item.previewConversationId ?? item.conversationId
  const conv =
    (focusedId !== undefined ? byId.get(focusedId) : undefined) ??
    (item.rootConversationId !== undefined ? byId.get(item.rootConversationId) : undefined)
  const openTab = item.openTabKey ? ctx.workspaceTabs.strip.tabs.find((tab) => tab.key === item.openTabKey) : undefined
  const isActive = item.openTabKey !== null && item.openTabKey === ctx.workspaceTabs.strip.activeKey
  const nav = resolveActivityItemNavigationAction(item, ctx.workspaceTabs)
  const subtitle = item.detail?.trim() || item.statusLabel
  return {
    id: `activity-scope:${item.id}`,
    kind: item.sourceKind === 'conversation' ? 'conversation' : 'resource',
    scope: 'activity',
    group: BUCKET_META[item.bucket].omniboxGroup,
    title: item.title,
    breadcrumb: [item.sourceLabel],
    ...(subtitle ? { subtitle } : {}),
    ...(item.metaText ? { metaText: item.metaText } : {}),
    icon: item.icon,
    ...(item.openTabKey
      ? {
          statusBadge: { label: ctx.t(isActive ? 'modals.omnibox.status.current' : 'shell.activity.openCue'), tone: isActive ? ('accent' as const) : ('neutral' as const) },
          workspaceTabKey: item.openTabKey,
          ...(isActive ? { workspaceTabActive: true } : {}),
          ...(openTab && openTab.fixed !== true ? { workspaceTabClosable: true } : {}),
        }
      : {}),
    workspaceTabStatusTone: item.statusTone,
    workspaceTabStatusLabel: item.statusLabel,
    ...(conv ? { conv } : {}),
    activity: {
      bucket: item.bucket,
      sourceKind: item.sourceKind,
      statusTone: item.statusTone,
      statusLabel: item.statusLabel,
      sourceLabel: item.sourceLabel,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
      ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
      openTabKey: item.openTabKey,
      ...(item.rootConversationId !== undefined ? { rootConversationId: item.rootConversationId, rootTitle: item.title } : {}),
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
        ? { surfaces: ['conversation', 'overview'], ...(item.conversationId !== undefined ? { conversationId: item.conversationId } : {}), ...(conv?.profileId ? { profileId: conv.profileId } : {}) }
        : { surfaces: ['screen'], ...(item.pluginId ? { pluginId: item.pluginId } : {}), ...(item.screenId ? { screenId: item.screenId } : {}) },
    searchTerms: {
      primary: dedupeStrings([item.title]),
      breadcrumb: dedupeStrings([item.sourceLabel]),
      aliases: dedupeStrings([
        ...buildStatusSearchAliases(item.statusTone, false, false, item.statusLabel),
        item.detail, item.metaText, item.pluginId, item.screenId,
        item.pluginId && item.screenId ? `${item.pluginId}/${item.screenId}` : undefined,
        conv?.profileId, conv?.cwd,
      ]),
    },
    intent: nav.kind === 'activate-tab' ? { type: 'activate-tab', tabKey: nav.tabKey, splitTarget: item.target } : { type: 'navigate', target: item.target },
  }
}

export const buildGlobalActivityScopeItems = (
  summary: GlobalActivitySummary | undefined,
  ctx: { conversations: ReadonlyArray<ConversationSummary>; workspaceTabs: Pick<WorkspaceTabsControllerState, 'strip' | 'targetByKey'>; t: WebMessageTranslator },
): OmniboxItem[] => (summary?.items.length ? summary.items.map((item) => buildActivityScopeOmniboxItem(item, ctx)) : [])
