/**
 * Pure Workspace Tabs contributor helpers for Omnibox (zero React/DOM deps).
 *
 * Shares 100% of its semantic grouping (`buildWorkspaceTabGroups`), subtitle
 * deduplication, and pruning predicates with `<WorkspaceTabBar>` and
 * `<MobileWorkspaceTabControls>` — zero plugin-ID hardcoding. Emits open tabs
 * in stable `strip.tabs` order while stamping `workspaceTabMruRank` so Omnibox
 * `all` quick-switching and search scoring keep MRU recency.
 */
import type { StatusLightTone } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'
import type { OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem, OmniboxItemAffinity, OmniboxTabGroupBucket } from '../omnibox/types.js'
import {
  buildWorkspaceTabGroups,
  buildWorkspaceTabMruKeys,
  isWorkspaceTabKeyPruned,
  parseWorkspaceTabKeyToTarget,
  resolveWorkspaceTabGroup,
  resolveWorkspaceTabGroupedSubtitle,
  resolveWorkspaceTabSubtitle,
  resolveWorkspaceTabTarget,
  type WorkspaceTabsCatalog,
} from './workspace-tabs-model.js'

export const MAX_OMNIBOX_CLOSED_TABS = 8

function buildCatalog(ctx: OmniboxDomainBuildContext): WorkspaceTabsCatalog {
  return {
    conversations: ctx.conversations,
    conversationsLoaded: true,
    background: ctx.background,
    plugins: ctx.plugins,
    pluginsLoaded: true,
    groupedUi: ctx.groupedUi,
    profiles: ctx.profiles,
    locale: ctx.locale,
    t: ctx.t,
  }
}

function resolveTabAffinity(
  target: ResolvedTarget | null,
  conv: ConversationSummary | undefined,
): OmniboxItemAffinity | undefined {
  if (target === null) return undefined
  switch (target.kind) {
    case 'conversation':
      return {
        surfaces: ['overview'],
        conversationId: target.conversationId,
        ...(conv?.profileId !== undefined ? { profileId: conv.profileId } : {}),
      }
    case 'agent':
      return {
        surfaces: ['agent'],
        profileId: target.profileId,
      }
    case 'screen':
      return {
        surfaces: ['screen'],
        pluginId: target.pluginId,
        screenId: target.screenId,
      }
    case 'overview':
      return { surfaces: ['overview'] }
    case 'profiles':
    case 'models':
    case 'skills':
    case 'nodes':
    case 'plugins':
      return { surfaces: [target.kind] }
  }
}

export function buildStatusSearchAliases(
  statusTone: StatusLightTone | undefined,
  dirty: boolean,
  preview: boolean,
  statusLabel: string | undefined,
): string[] {
  const aliases: string[] = []
  if (dirty) {
    aliases.push('dirty', 'unsaved', 'draft', '未保存', '草稿', '脏')
  }
  if (preview) {
    aliases.push('preview', '预览')
  }
  switch (statusTone) {
    case 'failed':
      aliases.push('error', 'failed', '报错', '异常', '失败')
      break
    case 'blocked':
      aliases.push('blocked', 'approval', 'ask', 'attention', '待审批', '阻塞', '需处理')
      break
    case 'done':
      aliases.push('done', 'unread', '未读', '已完成')
      break
    case 'working':
    case 'background':
      aliases.push('working', 'running', 'background', '运行中', '后台')
      break
    default:
      break
  }
  if (statusLabel !== undefined && statusLabel.trim() !== '') {
    aliases.push(statusLabel.trim())
  }
  return aliases
}

function findConversationForTarget(
  target: ResolvedTarget | null,
  convById: ReadonlyMap<number, ConversationSummary>,
): ConversationSummary | undefined {
  if (target === null || target.kind !== 'conversation') return undefined
  return convById.get(target.conversationId)
}

export function buildWorkspaceOpenTabItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const workspaceTabs = ctx.workspaceTabs
  if (workspaceTabs === undefined || workspaceTabs.strip.tabs.length === 0) {
    return []
  }

  const catalog = buildCatalog(ctx)
  const mruKeys = buildWorkspaceTabMruKeys(workspaceTabs.strip)
  const mruRankByKey = new Map<string, number>()
  mruKeys.forEach((key, index) => {
    if (!mruRankByKey.has(key)) mruRankByKey.set(key, index)
  })
  const fallbackRankBase = mruRankByKey.size
  const convById = new Map(ctx.conversations.map((c) => [c.id, c] as const))

  const activeKey = workspaceTabs.strip.activeKey
  const items: OmniboxItem[] = []

  workspaceTabs.strip.tabs.forEach((tab, tabIndex) => {
    const key = tab.key
    const mruRank = mruRankByKey.get(key) ?? fallbackRankBase + tabIndex
    const target = resolveWorkspaceTabTarget(workspaceTabs, key)
    const conv = findConversationForTarget(target, convById)
    const group = resolveWorkspaceTabGroup(key, catalog)
    const subtitle = tab.subtitle !== undefined && typeof tab.subtitle === 'string'
      ? tab.subtitle
      : resolveWorkspaceTabSubtitle(key, catalog)
    const groupedSubtitle = resolveWorkspaceTabGroupedSubtitle(key, catalog)
    const isActive = key === activeKey
    const isClosable = tab.fixed !== true
    const isPreview = tab.preview === true
    const isDirty = tab.dirty === true
    const affinity = resolveTabAffinity(target, conv)

    const aliases = dedupeStrings([
      ...buildStatusSearchAliases(tab.statusTone, isDirty, isPreview, tab.statusLabel),
      group.label,
      subtitle,
      groupedSubtitle,
      tab.title,
      ...(conv !== undefined ? [conv.profileId, `#${conv.id}`, String(conv.id), ...(conv.tags ?? [])] : []),
      ...(target?.kind === 'agent' ? [target.profileId, 'new topic', 'standby', '新话题', '待命'] : []),
      ...(target?.kind === 'screen' ? [target.pluginId, target.screenId, `${target.pluginId}/${target.screenId}`] : []),
    ])

    items.push({
      id: `tab:${key}`,
      kind: 'tab',
      scope: 'tabs',
      group: 'open-tabs',
      title: tab.label,
      ...(subtitle !== undefined && subtitle !== '' ? { subtitle } : {}),
      ...(groupedSubtitle !== undefined && groupedSubtitle !== '' ? { groupedSubtitle } : {}),
      ...(conv !== undefined ? { metaText: `#${conv.id}`, conv } : {}),
      ...(tab.icon !== undefined ? { icon: tab.icon } : {}),
      statusBadge: {
        label: isActive ? ctx.t('modals.omnibox.status.current') : ctx.t('modals.omnibox.status.open'),
        tone: isActive ? 'accent' : 'neutral',
      },
      ...(affinity !== undefined ? { affinity } : {}),
      workspaceTabKey: key,
      workspaceTabActive: isActive,
      workspaceTabClosable: isClosable,
      ...(isPreview ? { workspaceTabPreview: true } : {}),
      ...(isDirty ? { workspaceTabDirty: true } : {}),
      ...(tab.statusTone !== undefined ? { workspaceTabStatusTone: tab.statusTone } : {}),
      ...(tab.statusLabel !== undefined ? { workspaceTabStatusLabel: tab.statusLabel } : {}),
      workspaceTabMruRank: mruRank,
      searchTerms: {
        primary: dedupeStrings([tab.label, ...(conv !== undefined ? [conv.title] : [])]),
        breadcrumb: dedupeStrings([group.label]),
        aliases,
        ...(conv !== undefined ? { exactTokens: [`#${conv.id}`] } : {}),
      },
      intent: {
        type: 'activate-tab',
        tabKey: key,
        ...(target !== null ? { splitTarget: target } : {}),
      },
    })
  })

  return items
}

export function buildWorkspaceClosedTabItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const workspaceTabs = ctx.workspaceTabs
  if (workspaceTabs === undefined || workspaceTabs.recentlyClosed.length === 0) {
    return []
  }

  const catalog = buildCatalog(ctx)
  const openKeys = new Set(workspaceTabs.strip.tabs.map((tab) => tab.key))
  const convById = new Map(ctx.conversations.map((c) => [c.id, c] as const))
  const items: OmniboxItem[] = []

  for (const entry of workspaceTabs.recentlyClosed) {
    if (items.length >= MAX_OMNIBOX_CLOSED_TABS) break
    if (openKeys.has(entry.key)) continue
    if (isWorkspaceTabKeyPruned(entry.key, catalog)) continue

    const target = entry.target ?? parseWorkspaceTabKeyToTarget(entry.key)
    const conv = findConversationForTarget(target, convById)
    const group = resolveWorkspaceTabGroup(entry.key, catalog)
    const subtitle = resolveWorkspaceTabSubtitle(entry.key, catalog)
    const affinity = resolveTabAffinity(target, conv)
    const title =
      conv !== undefined && conv.title.trim() !== ''
        ? conv.title.trim()
        : entry.label.trim() || entry.key

    items.push({
      id: `closed-tab:${entry.key}`,
      kind: 'tab',
      scope: 'tabs',
      group: 'closed-tabs',
      title,
      ...(subtitle !== undefined && subtitle !== '' ? { subtitle } : {}),
      ...(conv !== undefined ? { metaText: `#${conv.id}`, conv } : {}),
      icon: 'rotate-ccw',
      statusBadge: {
        label: ctx.t('modals.omnibox.status.closed'),
        tone: 'neutral',
      },
      ...(affinity !== undefined ? { affinity } : {}),
      workspaceTabKey: entry.key,
      ...(conv !== undefined ? {} : {}),
      searchTerms: {
        primary: dedupeStrings([title, ...(conv !== undefined ? [conv.title] : [])]),
        breadcrumb: dedupeStrings([group.label]),
        aliases: dedupeStrings([
          'closed',
          'reopen',
          'restore',
          '最近关闭',
          '恢复',
          group.label,
          subtitle,
          ...(conv !== undefined ? [conv.profileId, `#${conv.id}`, String(conv.id), ...(conv.tags ?? [])] : []),
          ...(target?.kind === 'screen' ? [target.pluginId, target.screenId] : []),
        ]),
      },
      intent: {
        type: 'reopen-closed-tab',
        tabKey: entry.key,
        ...(target !== null ? { splitTarget: target } : {}),
      },
    })
  }

  return items
}

export function buildWorkspaceOmniboxTabGroups(
  ctx: OmniboxDomainBuildContext,
): OmniboxTabGroupBucket[] {
  const workspaceTabs = ctx.workspaceTabs
  if (workspaceTabs === undefined || workspaceTabs.strip.tabs.length === 0) {
    return []
  }

  const catalog = buildCatalog(ctx)
  const buckets = buildWorkspaceTabGroups(workspaceTabs.strip.tabs, catalog)
  const currentPrimary = ctx.primaryTarget

  return buckets.map((bucket) => {
    const showDirectory =
      bucket.directoryTarget !== undefined &&
      (currentPrimary === undefined || !isSameResolvedTarget(currentPrimary, bucket.directoryTarget))
    return {
      id: bucket.id,
      label: bucket.label,
      icon: bucket.icon,
      itemKeys: bucket.itemKeys,
      ...(showDirectory && bucket.directoryTarget !== undefined
        ? {
            directoryLabel: ctx.t('shell.tabs.directory'),
            directoryTarget: bucket.directoryTarget,
          }
        : {}),
    }
  })
}
