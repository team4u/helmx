import { conversationOmniboxModule } from '../conversation/omnibox-contributor.js'
import { modelsOmniboxModule } from '../models/omnibox-contributor.js'
import { nodesOmniboxModule } from '../nodes/omnibox-contributor.js'
import { overviewOmniboxModule } from '../overview/omnibox-contributor.js'
import { pluginsOmniboxModule } from '../plugins/omnibox-contributor.js'
import { profilesOmniboxModule } from '../profiles/omnibox-contributor.js'
import { shellOmniboxModule } from '../shell/omnibox-contributor.js'
import { skillsOmniboxModule } from '../skills/omnibox-contributor.js'
import type { ScreenSpec } from '@helmx/protocol/browser'
import type { QualifiedUiSpec } from '../lib/types.js'
import { targetToWorkspaceTabKey } from '../shell/workspace-tabs-model.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from './domain-module.js'
import type { OmniboxItem, OmniboxTabGroupBucket } from './types.js'

export const OMNIBOX_DOMAIN_MODULES: ReadonlyArray<OmniboxDomainModule> = [
  conversationOmniboxModule, overviewOmniboxModule, profilesOmniboxModule, modelsOmniboxModule,
  skillsOmniboxModule, nodesOmniboxModule, pluginsOmniboxModule, shellOmniboxModule,
]

export interface CollectedOmniboxDomainCatalog {
  activeSurfaceSpec: OmniboxActiveSurfaceSpec
  openTabItems: OmniboxItem[]
  closedTabItems: OmniboxItem[]
  tabGroups: OmniboxTabGroupBucket[]
  contextItems: OmniboxItem[]
  recentConversationItems: OmniboxItem[]
  pageItems: OmniboxItem[]
  commandItems: OmniboxItem[]
  conversationItems: OmniboxItem[]
}

export function isDirectWorkspaceTabItem(item: OmniboxItem): boolean {
  if (item.intent.type !== 'navigate') return false
  const t = item.intent.target
  switch (t.kind) {
    case 'group': return true
    case 'conversation': return item.kind === 'conversation'
    case 'overview':
    case 'screen': return t.params === undefined || Object.keys(t.params).length === 0
    case 'profiles': return t.profileId === undefined && t.tab === undefined && t.templateId === undefined
    case 'models': return t.providerId === undefined && t.tab === undefined
    case 'skills': return t.skillId === undefined && t.nodeId === undefined
    case 'nodes': return t.nodeId === undefined
    case 'plugins': return t.pluginId === undefined && t.tab === undefined && t.coreOwner === undefined && t.coreAction === undefined
    case 'agent': return false
  }
}

function annotateOpenWorkspaceTabBadge(
  items: OmniboxItem[],
  openTabByKey: ReadonlyMap<string, OmniboxItem>,
  openKeys: ReadonlySet<string> | undefined,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  openLabel: string,
  currentLabel: string,
): OmniboxItem[] {
  if (openTabByKey.size === 0 && !openKeys?.size) return items
  let changed = false
  const out = items.map((item) => {
    if (!isDirectWorkspaceTabItem(item) || item.intent.type !== 'navigate') return item
    const tabKey = targetToWorkspaceTabKey(item.intent.target, screens)
    const openTab = openTabByKey.get(tabKey)
    if (openTab !== undefined) {
      changed = true
      const active = openTab.workspaceTabActive === true
      return {
        ...item,
        statusBadge: item.statusBadge ?? { label: active ? currentLabel : openLabel, tone: active ? ('accent' as const) : ('neutral' as const) },
        workspaceTabKey: tabKey,
        ...(active ? { workspaceTabActive: true } : {}),
        ...(openTab.workspaceTabClosable === true ? { workspaceTabClosable: true } : {}),
        ...(openTab.workspaceTabPreview === true ? { workspaceTabPreview: true } : {}),
        ...(openTab.workspaceTabDirty === true ? { workspaceTabDirty: true } : {}),
        ...(openTab.workspaceTabStatusTone !== undefined ? { workspaceTabStatusTone: openTab.workspaceTabStatusTone } : {}),
        ...(openTab.workspaceTabStatusLabel !== undefined ? { workspaceTabStatusLabel: openTab.workspaceTabStatusLabel } : {}),
        ...(openTab.workspaceTabMruRank !== undefined ? { workspaceTabMruRank: openTab.workspaceTabMruRank } : {}),
      }
    }
    if (!openKeys?.has(tabKey)) return item
    changed = true
    return {
      ...item,
      workspaceTabKey: tabKey,
      ...(item.statusBadge === undefined ? { statusBadge: { label: openLabel, tone: 'neutral' as const } } : {}),
    }
  })
  return changed ? out : items
}

export function collectOmniboxDomainCatalog(
  ctx: OmniboxDomainBuildContext,
  modules: ReadonlyArray<OmniboxDomainModule> = OMNIBOX_DOMAIN_MODULES,
): CollectedOmniboxDomainCatalog {
  const openTabItems: OmniboxItem[] = []
  const closedTabItems: OmniboxItem[] = []
  const tabGroups: OmniboxTabGroupBucket[] = []
  const contextItems: OmniboxItem[] = []
  const recentConversationItems: OmniboxItem[] = []
  const pageItems: OmniboxItem[] = []
  const commandItems: OmniboxItem[] = []
  const conversationItems: OmniboxItem[] = []
  let activeSurfaceSpec: OmniboxActiveSurfaceSpec | null = null

  for (const mod of modules) {
    if (mod.buildOpenTabItems) openTabItems.push(...mod.buildOpenTabItems(ctx))
    if (mod.buildClosedTabItems) closedTabItems.push(...mod.buildClosedTabItems(ctx))
    if (mod.buildTabGroups) tabGroups.push(...mod.buildTabGroups(ctx))
    if (mod.buildContextCommands) contextItems.push(...mod.buildContextCommands(ctx))
    if (mod.buildRecentConversationItems) recentConversationItems.push(...mod.buildRecentConversationItems(ctx))
    if (mod.buildPageItems) pageItems.push(...mod.buildPageItems(ctx))
    if (mod.buildCommandItems) commandItems.push(...mod.buildCommandItems(ctx))
    if (mod.buildConversationItems) conversationItems.push(...mod.buildConversationItems(ctx))
    if (activeSurfaceSpec === null && mod.describeActiveSurface) activeSurfaceSpec = mod.describeActiveSurface(ctx)
  }

  const openTabByKey = new Map<string, OmniboxItem>()
  for (const tab of openTabItems) {
    if (tab.workspaceTabKey !== undefined && !openTabByKey.has(tab.workspaceTabKey)) openTabByKey.set(tab.workspaceTabKey, tab)
  }
  const annotate = (list: OmniboxItem[]) =>
    annotateOpenWorkspaceTabBadge(list, openTabByKey, ctx.openWorkspaceTabKeys, ctx.groupedUi.screens, ctx.t('modals.omnibox.status.open'), ctx.t('modals.omnibox.status.current'))

  return {
    activeSurfaceSpec: activeSurfaceSpec ?? { surface: ctx.activeSurface, label: ctx.activeSurface.kind },
    openTabItems,
    closedTabItems,
    tabGroups,
    contextItems,
    recentConversationItems: annotate(recentConversationItems),
    pageItems: annotate(pageItems),
    commandItems,
    conversationItems: annotate(conversationItems),
  }
}
