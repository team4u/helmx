import type { StatusLightTone, TabStripItem } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { conversationIndex } from '../lib/conversation-index.js'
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

function tabItem(
  catalog: WorkspaceTabsCatalog, tab: TabStripItem, target: ResolvedTarget | null,
  location?: { activeKey: string; rank: number },
): OmniboxItem {
  const { key, label } = tab
  const open = location && tab
  const active = key === location?.activeKey
  const conv = target?.kind === 'conversation' ? conversationIndex(catalog.conversations).get(target.conversationId) : undefined
  const group = resolveWorkspaceTabGroup(key, catalog)
  const subtitle = open?.subtitle ?? resolveWorkspaceTabSubtitle(key, catalog)
  const groupedSubtitle = open && resolveWorkspaceTabGroupedSubtitle(key, catalog)
  const title = open ? label : conv?.title.trim() || label.trim() || key
  const affinity = resolveTabAffinity(target, conv)
  const icon = open ? open.icon : 'rotate-ccw'
  const aliases = open ? buildStatusSearchAliases(open.statusTone, !!open.dirty, !!open.preview, open.statusLabel)
    : ['closed', 'reopen', 'restore', '最近关闭', '恢复']
  aliases.push(group.label, subtitle ?? '', groupedSubtitle ?? '', open?.title ?? '')
  if (conv) aliases.push(conv.profileId, `#${conv.id}`, String(conv.id), ...(conv.tags ?? []))
  if (open && target?.kind === 'agent') aliases.push(target.profileId, 'new topic', 'standby', '新话题', '待命')
  if (target?.kind === 'screen') {
    aliases.push(target.pluginId, target.screenId)
    if (open) aliases.push(`${target.pluginId}/${target.screenId}`)
  }
  const item: OmniboxItem = {
    id: `${open ? 'tab' : 'closed-tab'}:${key}`,
    kind: 'tab',
    scope: 'tabs',
    group: open ? 'open-tabs' : 'closed-tabs',
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(groupedSubtitle ? { groupedSubtitle } : {}),
    ...(conv ? { metaText: `#${conv.id}`, conv } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(affinity ? { affinity } : {}),
    workspaceTabKey: key,
    statusBadge: {
      label: catalog.t(!open ? 'modals.omnibox.status.closed' : active ? 'modals.omnibox.status.current' : 'modals.omnibox.status.open'),
      tone: active ? 'accent' : 'neutral',
    },
    searchTerms: {
      primary: dedupeStrings([title, conv?.title]),
      breadcrumb: dedupeStrings([group.label]),
      aliases: dedupeStrings(aliases),
      ...(open && conv ? { exactTokens: [`#${conv.id}`] } : {}),
    },
    intent: {
      type: open ? 'activate-tab' : 'reopen-closed-tab', tabKey: key,
      ...(target && !isPaneGroupTab(key) ? { splitTarget: target } : {}),
    },
  }
  if (location) {
    item.workspaceTabActive = active
    item.workspaceTabClosable = !tab.fixed
    item.workspaceTabMruRank = location.rank
    if (tab.preview) item.workspaceTabPreview = true
    if (tab.dirty) item.workspaceTabDirty = true
    if (tab.statusTone !== undefined) item.workspaceTabStatusTone = tab.statusTone
    if (tab.statusLabel !== undefined) item.workspaceTabStatusLabel = tab.statusLabel
  }
  return item
}

export function buildWorkspaceOpenTabItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const workspace = ctx.workspaceTabs
  if (!workspace?.strip.tabs.length) return []
  const catalog = buildCatalog(ctx)
  const ranks = new Map(buildWorkspaceTabMruKeys(workspace.strip).map((key, i) => [key, i]))
  return workspace.strip.tabs.map((tab, i) => tabItem(catalog, tab, resolveWorkspaceTabTarget(workspace, tab.key),
    { activeKey: workspace.strip.activeKey, rank: ranks.get(tab.key) ?? ranks.size + i }))
}

export function buildWorkspaceClosedTabItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const workspace = ctx.workspaceTabs
  if (!workspace?.recentlyClosed.length) return []
  const catalog = buildCatalog(ctx)
  const openKeys = new Set(workspace.strip.tabs.map((tab) => tab.key))
  return workspace.recentlyClosed
    .filter(({ key }) => !openKeys.has(key) && !isWorkspaceTabKeyPruned(key, catalog))
    .slice(0, MAX_OMNIBOX_CLOSED_TABS)
    .map((entry) => tabItem(catalog, entry, entry.target ?? parseWorkspaceTabKeyToTarget(entry.key)))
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
