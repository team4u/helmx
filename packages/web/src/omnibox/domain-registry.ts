/**
 * Static, pure-function Omnibox domain module assembly (zero mutable global registry).
 *
 * Every domain owns its own `omnibox-contributor.ts` file; this module wires the
 * static list in deterministic display priority and collects the synchronous 0ms
 * catalog plus active-surface presentation spec in one pass.
 */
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
import type {
  OmniboxActiveSurfaceSpec,
  OmniboxDomainBuildContext,
  OmniboxDomainModule,
} from './domain-module.js'
import type { OmniboxItem, OmniboxTabGroupBucket } from './types.js'

export const OMNIBOX_DOMAIN_MODULES: ReadonlyArray<OmniboxDomainModule> = [
  conversationOmniboxModule,
  overviewOmniboxModule,
  profilesOmniboxModule,
  modelsOmniboxModule,
  skillsOmniboxModule,
  nodesOmniboxModule,
  pluginsOmniboxModule,
  shellOmniboxModule,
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

/**
 * Whether an Omnibox item navigates directly to a canonical workspace tab
 * (conversation, root overview, root plugin screen, or root settings center).
 */
export function isDirectWorkspaceTabItem(item: OmniboxItem): boolean {
  if (item.intent.type !== 'navigate') return false
  const target = item.intent.target
  switch (target.kind) {
    case 'conversation':
      return item.kind === 'conversation'
    case 'overview':
    case 'screen':
      return target.params === undefined || Object.keys(target.params).length === 0
    case 'profiles':
      return target.profileId === undefined && target.tab === undefined && target.templateId === undefined
    case 'models':
      return target.providerId === undefined && target.tab === undefined
    case 'skills':
      return target.skillId === undefined && target.nodeId === undefined
    case 'nodes':
      return target.nodeId === undefined
    case 'plugins':
      return (
        target.pluginId === undefined &&
        target.tab === undefined &&
        target.coreOwner === undefined &&
        target.coreAction === undefined
      )
    case 'agent':
      return false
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
  if (openTabByKey.size === 0 && (openKeys === undefined || openKeys.size === 0)) return items
  let changed = false
  const out = items.map((item) => {
    if (!isDirectWorkspaceTabItem(item)) return item
    if (item.intent.type !== 'navigate') return item
    const tabKey = targetToWorkspaceTabKey(item.intent.target, screens)
    const openTab = openTabByKey.get(tabKey)
    if (openTab !== undefined) {
      changed = true
      const statusBadge =
        item.statusBadge ??
        ({
          label: openTab.workspaceTabActive === true ? currentLabel : openLabel,
          tone: openTab.workspaceTabActive === true ? ('accent' as const) : ('neutral' as const),
        })
      return {
        ...item,
        statusBadge,
        workspaceTabKey: tabKey,
        ...(openTab.workspaceTabActive === true ? { workspaceTabActive: true } : {}),
        ...(openTab.workspaceTabClosable === true ? { workspaceTabClosable: true } : {}),
        ...(openTab.workspaceTabPreview === true ? { workspaceTabPreview: true } : {}),
        ...(openTab.workspaceTabDirty === true ? { workspaceTabDirty: true } : {}),
        ...(openTab.workspaceTabStatusTone !== undefined
          ? { workspaceTabStatusTone: openTab.workspaceTabStatusTone }
          : {}),
        ...(openTab.workspaceTabStatusLabel !== undefined
          ? { workspaceTabStatusLabel: openTab.workspaceTabStatusLabel }
          : {}),
        ...(openTab.workspaceTabMruRank !== undefined
          ? { workspaceTabMruRank: openTab.workspaceTabMruRank }
          : {}),
      }
    }
    if (openKeys === undefined || !openKeys.has(tabKey)) return item
    changed = true
    return {
      ...item,
      workspaceTabKey: tabKey,
      ...(item.statusBadge === undefined
        ? { statusBadge: { label: openLabel, tone: 'neutral' as const } }
        : {}),
    }
  })
  return changed ? out : items
}

/**
 * Purely collects all synchronous 0ms domain items and resolves the active surface spec
 * from `modules` (defaults to the static `OMNIBOX_DOMAIN_MODULES` list).
 */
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
    if (mod.buildOpenTabItems !== undefined) {
      openTabItems.push(...mod.buildOpenTabItems(ctx))
    }
    if (mod.buildClosedTabItems !== undefined) {
      closedTabItems.push(...mod.buildClosedTabItems(ctx))
    }
    if (mod.buildTabGroups !== undefined) {
      tabGroups.push(...mod.buildTabGroups(ctx))
    }
    if (mod.buildContextCommands !== undefined) {
      contextItems.push(...mod.buildContextCommands(ctx))
    }
    if (mod.buildRecentConversationItems !== undefined) {
      recentConversationItems.push(...mod.buildRecentConversationItems(ctx))
    }
    if (mod.buildPageItems !== undefined) {
      pageItems.push(...mod.buildPageItems(ctx))
    }
    if (mod.buildCommandItems !== undefined) {
      commandItems.push(...mod.buildCommandItems(ctx))
    }
    if (mod.buildConversationItems !== undefined) {
      conversationItems.push(...mod.buildConversationItems(ctx))
    }
    if (activeSurfaceSpec === null && mod.describeActiveSurface !== undefined) {
      activeSurfaceSpec = mod.describeActiveSurface(ctx)
    }
  }

  const openTabByKey = new Map<string, OmniboxItem>()
  for (const tabItem of openTabItems) {
    if (tabItem.workspaceTabKey !== undefined && !openTabByKey.has(tabItem.workspaceTabKey)) {
      openTabByKey.set(tabItem.workspaceTabKey, tabItem)
    }
  }

  const openLabel = ctx.t('modals.omnibox.status.open')
  const currentLabel = ctx.t('modals.omnibox.status.current')
  const openKeys = ctx.openWorkspaceTabKeys
  const screens = ctx.groupedUi.screens

  return {
    activeSurfaceSpec: activeSurfaceSpec ?? {
      surface: ctx.activeSurface,
      label: ctx.activeSurface.kind,
    },
    openTabItems,
    closedTabItems,
    tabGroups,
    contextItems,
    recentConversationItems: annotateOpenWorkspaceTabBadge(
      recentConversationItems,
      openTabByKey,
      openKeys,
      screens,
      openLabel,
      currentLabel,
    ),
    pageItems: annotateOpenWorkspaceTabBadge(
      pageItems,
      openTabByKey,
      openKeys,
      screens,
      openLabel,
      currentLabel,
    ),
    commandItems,
    conversationItems: annotateOpenWorkspaceTabBadge(
      conversationItems,
      openTabByKey,
      openKeys,
      screens,
      openLabel,
      currentLabel,
    ),
  }
}
