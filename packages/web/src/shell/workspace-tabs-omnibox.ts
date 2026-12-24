import type { StatusLightTone } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'
import type { OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { isPaneGroupTab } from './pane-actions.js'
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

const STATUS_ALIASES: Partial<Record<StatusLightTone, readonly string[]>> = {
  failed: ['error', 'failed', '报错', '异常', '失败'],
  blocked: ['blocked', 'approval', 'ask', 'attention', '待审批', '阻塞', '需处理'],
  done: ['done', 'unread', '未读', '已完成'],
  working: ['working', 'running', 'background', '运行中', '后台'],
  background: ['working', 'running', 'background', '运行中', '后台'],
}

const buildCatalog = (ctx: OmniboxDomainBuildContext): WorkspaceTabsCatalog => ({
  conversations: ctx.conversations,
  conversationsLoaded: true,
  background: ctx.background,
  plugins: ctx.plugins,
  pluginsLoaded: true,
  groupedUi: ctx.groupedUi,
  profiles: ctx.profiles,
  locale: ctx.locale,
  t: ctx.t,
})

function resolveTabAffinity(target: ResolvedTarget | null, conv?: ConversationSummary): OmniboxItemAffinity | undefined {
  if (!target) return undefined
  switch (target.kind) {
    case 'group': return undefined
    case 'conversation': return { surfaces: ['overview'], conversationId: target.conversationId, ...(conv?.profileId ? { profileId: conv.profileId } : {}) }
    case 'agent': return { surfaces: ['agent'], profileId: target.profileId }
    case 'screen': return { surfaces: ['screen'], pluginId: target.pluginId, screenId: target.screenId }
    default: return { surfaces: [target.kind] }
  }
}

export function buildStatusSearchAliases(
  statusTone: StatusLightTone | undefined,
  dirty: boolean,
  preview: boolean,
  statusLabel: string | undefined,
): string[] {
  const aliases: string[] = []
  if (dirty) aliases.push('dirty', 'unsaved', 'draft', '未保存', '草稿', '脏')
  if (preview) aliases.push('preview', '预览')
  if (statusTone && STATUS_ALIASES[statusTone]) aliases.push(...STATUS_ALIASES[statusTone]!)
  if (statusLabel?.trim()) aliases.push(statusLabel.trim())
  return aliases
}

const findConv = (target: ResolvedTarget | null, convById: ReadonlyMap<number, ConversationSummary>) =>
  target?.kind === 'conversation' ? convById.get(target.conversationId) : undefined

export function buildWorkspaceOpenTabItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const workspaceTabs = ctx.workspaceTabs
  if (!workspaceTabs?.strip.tabs.length) return []
  const catalog = buildCatalog(ctx)
  const mruRankByKey = new Map<string, number>()
  buildWorkspaceTabMruKeys(workspaceTabs.strip).forEach((k, i) => {
    if (!mruRankByKey.has(k)) mruRankByKey.set(k, i)
  })
  const convById = new Map(ctx.conversations.map((c) => [c.id, c] as const))
  const { activeKey, tabs } = workspaceTabs.strip

  return tabs.map((tab, i) => {
    const target = resolveWorkspaceTabTarget(workspaceTabs, tab.key)
    const conv = findConv(target, convById)
    const group = resolveWorkspaceTabGroup(tab.key, catalog)
    const subtitle = typeof tab.subtitle === 'string' ? tab.subtitle : resolveWorkspaceTabSubtitle(tab.key, catalog)
    const groupedSubtitle = resolveWorkspaceTabGroupedSubtitle(tab.key, catalog)
    const isActive = tab.key === activeKey
    const isPreview = tab.preview === true
    const isDirty = tab.dirty === true
    const affinity = resolveTabAffinity(target, conv)
    return {
      id: `tab:${tab.key}`,
      kind: 'tab',
      scope: 'tabs',
      group: 'open-tabs',
      title: tab.label,
      ...(subtitle ? { subtitle } : {}),
      ...(groupedSubtitle ? { groupedSubtitle } : {}),
      ...(conv ? { metaText: `#${conv.id}`, conv } : {}),
      ...(tab.icon !== undefined ? { icon: tab.icon } : {}),
      statusBadge: { label: ctx.t(isActive ? 'modals.omnibox.status.current' : 'modals.omnibox.status.open'), tone: isActive ? 'accent' : 'neutral' },
      ...(affinity ? { affinity } : {}),
      workspaceTabKey: tab.key,
      workspaceTabActive: isActive,
      workspaceTabClosable: tab.fixed !== true,
      ...(isPreview ? { workspaceTabPreview: true } : {}),
      ...(isDirty ? { workspaceTabDirty: true } : {}),
      ...(tab.statusTone !== undefined ? { workspaceTabStatusTone: tab.statusTone } : {}),
      ...(tab.statusLabel !== undefined ? { workspaceTabStatusLabel: tab.statusLabel } : {}),
      workspaceTabMruRank: mruRankByKey.get(tab.key) ?? mruRankByKey.size + i,
      searchTerms: {
        primary: dedupeStrings([tab.label, ...(conv ? [conv.title] : [])]),
        breadcrumb: dedupeStrings([group.label]),
        aliases: dedupeStrings([
          ...buildStatusSearchAliases(tab.statusTone, isDirty, isPreview, tab.statusLabel),
          group.label,
          subtitle,
          groupedSubtitle,
          tab.title,
          ...(conv ? [conv.profileId, `#${conv.id}`, String(conv.id), ...(conv.tags ?? [])] : []),
          ...(target?.kind === 'agent' ? [target.profileId, 'new topic', 'standby', '新话题', '待命'] : []),
          ...(target?.kind === 'screen' ? [target.pluginId, target.screenId, `${target.pluginId}/${target.screenId}`] : []),
        ]),
        ...(conv ? { exactTokens: [`#${conv.id}`] } : {}),
      },
      intent: { type: 'activate-tab', tabKey: tab.key, ...(target && !isPaneGroupTab(tab.key) ? { splitTarget: target } : {}) },
    }
  })
}

export function buildWorkspaceClosedTabItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const workspaceTabs = ctx.workspaceTabs
  if (!workspaceTabs?.recentlyClosed.length) return []
  const catalog = buildCatalog(ctx)
  const openKeys = new Set(workspaceTabs.strip.tabs.map((t) => t.key))
  const convById = new Map(ctx.conversations.map((c) => [c.id, c] as const))
  const items: OmniboxItem[] = []

  for (const entry of workspaceTabs.recentlyClosed) {
    if (items.length >= MAX_OMNIBOX_CLOSED_TABS) break
    if (openKeys.has(entry.key) || isWorkspaceTabKeyPruned(entry.key, catalog)) continue
    const target = entry.target ?? parseWorkspaceTabKeyToTarget(entry.key)
    const conv = findConv(target, convById)
    const group = resolveWorkspaceTabGroup(entry.key, catalog)
    const subtitle = resolveWorkspaceTabSubtitle(entry.key, catalog)
    const affinity = resolveTabAffinity(target, conv)
    const title = conv?.title.trim() || entry.label.trim() || entry.key
    items.push({
      id: `closed-tab:${entry.key}`,
      kind: 'tab',
      scope: 'tabs',
      group: 'closed-tabs',
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(conv ? { metaText: `#${conv.id}`, conv } : {}),
      icon: 'rotate-ccw',
      statusBadge: { label: ctx.t('modals.omnibox.status.closed'), tone: 'neutral' },
      ...(affinity ? { affinity } : {}),
      workspaceTabKey: entry.key,
      searchTerms: {
        primary: dedupeStrings([title, ...(conv ? [conv.title] : [])]),
        breadcrumb: dedupeStrings([group.label]),
        aliases: dedupeStrings([
          'closed', 'reopen', 'restore', '最近关闭', '恢复',
          group.label,
          subtitle,
          ...(conv ? [conv.profileId, `#${conv.id}`, String(conv.id), ...(conv.tags ?? [])] : []),
          ...(target?.kind === 'screen' ? [target.pluginId, target.screenId] : []),
        ]),
      },
      intent: { type: 'reopen-closed-tab', tabKey: entry.key, ...(target && !isPaneGroupTab(entry.key) ? { splitTarget: target } : {}) },
    })
  }
  return items
}

export function buildWorkspaceOmniboxTabGroups(ctx: OmniboxDomainBuildContext): OmniboxTabGroupBucket[] {
  const workspaceTabs = ctx.workspaceTabs
  if (!workspaceTabs?.strip.tabs.length) return []
  return buildWorkspaceTabGroups(workspaceTabs.strip.tabs, buildCatalog(ctx)).map((bucket) => ({
    id: bucket.id,
    label: bucket.label,
    icon: bucket.icon,
    itemKeys: bucket.itemKeys,
    ...(bucket.directoryTarget && (!ctx.primaryTarget || !isSameResolvedTarget(ctx.primaryTarget, bucket.directoryTarget))
      ? { directoryLabel: ctx.t('shell.tabs.directory'), directoryTarget: bucket.directoryTarget }
      : {}),
  }))
}
