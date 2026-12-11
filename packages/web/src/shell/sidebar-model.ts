/**
 * 侧栏「智能体站位」、视图入口分流与分屏在场推导纯函数（零 React 依赖）。
 */
import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type LocalizedText,
  type Profile,
  type ScreenSpec,
  type SidebarItemBadgeSpec,
  type SidebarItemSpec,
  type SidebarViewsPreference,
  type UiPreferences,
} from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import {
  collectQuickEntryScreenKeys,
  isQuickEntryScreenTarget,
  matchesScreenEntryTarget,
} from '../lib/space-navigation.js'
import {
  CENTER_TARGETS,
  resolveTargetString,
  type HelmxStoreValue,
  type QualifiedUiSpec,
  type ResolvedTarget,
} from '../lib/types.js'
import {
  collectEnabledPluginIds,
  isHumanSelectableProfile,
  isProfileVisible,
} from './conversation-status-model.js'
import {
  buildCanonicalScreenSidebarEntries,
  isEffectiveQuickEntry,
  partitionSidebarViewEntries,
  screenKeyOf,
} from './rail-views-preference.js'
import {
  SIDEBAR_BADGE_STATUS_TONE,
  resolveSidebarItemBadge,
  type ResolvedSidebarBadge,
} from './screen-status-model.js'
import {
  resolveWorkspaceTabTarget,
  targetToWorkspaceTabKey,
  type WorkspaceTabsControllerState,
} from './workspace-tabs-model.js'

const DEFAULT_ASSISTANT_PROFILE_ID = 'assistant'
const DEFAULT_ASSISTANT_SIDEBAR_LABEL: LocalizedText = { en: 'Personal Assistant', 'zh-CN': '个人助理' }

export interface SidebarPartition {
  pinnedProfileIds: Set<string>
  pinnedConversationIds: Set<number>
}

export interface AgentStanding {
  profileId: string
  label: string
  order: number
  canCreateConversation: boolean
  conversations: ConversationSummary[]
  primaryConversation: ConversationSummary | null
}

export interface SidebarViewItem {
  key: string
  pluginId: string
  label: string
  icon: string
  order: number
  target: ResolvedTarget
  badge?: SidebarItemBadgeSpec
}

export interface AgentStandingsInput {
  profiles: Profile[]
  conversations: ConversationSummary[]
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  sidebarItems?: Array<QualifiedUiSpec<SidebarItemSpec>>
  locale: HelmxLocale
}

interface SidebarPinMeta {
  label?: LocalizedText
  order?: number
}

export interface SidebarBadgeDocRef {
  pluginId: string
  doc: string
}

export interface SidebarTargetPresence {
  inPrimary: boolean
  inSplit: boolean
  active: boolean
  splitSecondary: boolean
  focused: boolean
  paneTag: 'Main' | 'Split' | 'Main·Split' | null
}

export type SidebarStoreView = Pick<
  HelmxStoreValue,
  | 'primaryTarget'
  | 'rightTarget'
  | 'rightOpen'
  | 'focusedPanel'
  | 'conversations'
  | 'profiles'
  | 'plugins'
  | 'groupedUi'
  | 'locale'
  | 'openTarget'
  | 'pushNotice'
> & {
  uiPreferences?: UiPreferences
}

export { SIDEBAR_BADGE_STATUS_TONE, resolveSidebarItemBadge, type ResolvedSidebarBadge }

export function partitionSidebarUi(
  sidebarItems: Array<QualifiedUiSpec<SidebarItemSpec>>,
): SidebarPartition {
  const pinnedProfileIds = new Set<string>()
  const pinnedConversationIds = new Set<number>()
  for (const item of sidebarItems) {
    const target = item.spec.target
    if (!target) continue
    if (target.startsWith('conversation:profile:')) {
      const pid = target.slice('conversation:profile:'.length).trim()
      if (pid) pinnedProfileIds.add(pid)
    } else if (target.startsWith('conversation:')) {
      const rest = target.slice('conversation:'.length).trim()
      if (rest.startsWith('profile:') || rest.startsWith('tag:')) continue
      const idNum = Number(rest)
      if (Number.isInteger(idNum) && idNum > 0) pinnedConversationIds.add(idNum)
    }
  }
  return { pinnedProfileIds, pinnedConversationIds }
}

export function isConversationArchivable(
  conv: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy' | 'tags'>,
): boolean {
  return conv.parentConversationId === undefined && (conv.ownedBy ?? 'human') === 'human'
}

export function isConversationBulkDeletable(
  conv: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy' | 'tags' | 'status'>,
): boolean {
  if (conv.parentConversationId !== undefined) return false
  return (conv.ownedBy ?? 'human') === 'human' || (conv.status !== 'working' && conv.status !== 'blocked')
}

export function isConversationBulkSelectable(conv: ConversationSummary): boolean {
  return isConversationArchivable(conv) || isConversationBulkDeletable(conv)
}

export function isConversationDeletable(
  conv: Pick<ConversationSummary, 'id' | 'ownedBy'> & { status?: ConversationSummary['status'] },
): boolean {
  if ((conv.ownedBy ?? 'human') === 'human') return true
  return conv.status !== undefined && conv.status !== 'working' && conv.status !== 'blocked'
}

export function buildAgentStandings(input: AgentStandingsInput): AgentStanding[] {
  const { profiles, conversations, plugins, sidebarItems = [], locale } = input
  const enabledPluginIds = collectEnabledPluginIds(plugins)
  const partition = partitionSidebarUi(sidebarItems)

  const visibleProfiles = profiles.filter((p) => isProfileVisible(p, enabledPluginIds))
  const visibleProfileIds = new Set(visibleProfiles.map((p) => p.id))

  const pinMeta = new Map<string, SidebarPinMeta>()
  const convById = new Map(conversations.map((c) => [c.id, c] as const))
  for (const item of sidebarItems) {
    const target = item.spec.target
    if (!target) continue
    let pid: string | null = null
    if (target.startsWith('conversation:profile:')) {
      pid = target.slice('conversation:profile:'.length).trim() || null
    } else if (target.startsWith('conversation:')) {
      const rest = target.slice('conversation:'.length).trim()
      if (/^\d+$/.test(rest)) pid = convById.get(Number(rest))?.profileId ?? null
    }
    if (pid && !pinMeta.has(pid)) {
      pinMeta.set(pid, { label: item.spec.label, order: item.spec.order })
    }
  }

  const byProfile = new Map<string, ConversationSummary[]>()
  const orphanProfileIds = new Set<string>()
  const knownProfileIds = new Set(profiles.map((p) => p.id))
  for (const c of conversations) {
    if (c.parentConversationId !== undefined || isConversationArchived(c)) continue
    const isHuman = (c.ownedBy ?? 'human') === 'human'
    if (
      !isHuman &&
      !(
        visibleProfileIds.has(c.profileId) &&
        (c.ownedBy === 'helmx' ||
          partition.pinnedConversationIds.has(c.id) ||
          partition.pinnedProfileIds.has(c.profileId))
      )
    ) {
      continue
    }
    const list = byProfile.get(c.profileId)
    if (list) list.push(c)
    else byProfile.set(c.profileId, [c])
    if (isHuman && !visibleProfileIds.has(c.profileId) && !knownProfileIds.has(c.profileId)) {
      orphanProfileIds.add(c.profileId)
    }
  }

  // 常驻会话置顶，其余按 createdAt 倒序（刻意不用 updatedAt 防流式输出跳位）。
  const residentTier = (c: ConversationSummary): number =>
    c.ownedBy === 'helmx' ? 1 : partition.pinnedConversationIds.has(c.id) ? 2 : 3
  const sortAgentConversations = (list: ConversationSummary[]): ConversationSummary[] =>
    [...list].sort(
      (a, b) => residentTier(a) - residentTier(b) || b.createdAt - a.createdAt || b.id - a.id,
    )

  const standings: AgentStanding[] = []
  const emitStanding = (
    profileId: string,
    profile: Profile | undefined,
    meta: SidebarPinMeta | undefined,
    order: number,
    canCreateConversation: boolean,
  ): void => {
    const sorted = sortAgentConversations(byProfile.get(profileId) ?? [])
    standings.push({
      profileId,
      label:
        (meta?.label !== undefined ? resolveLocalizedText(meta.label, locale) : '') ||
        profile?.name ||
        profileId,
      order,
      canCreateConversation,
      conversations: sorted,
      primaryConversation: sorted[0] ?? null,
    })
  }

  for (const profile of visibleProfiles) {
    const meta = pinMeta.get(profile.id)
    const effectiveMeta: SidebarPinMeta | undefined =
      meta ??
      (profile.id === DEFAULT_ASSISTANT_PROFILE_ID
        ? {
            ...(profile.name === undefined || profile.name === 'Personal Assistant'
              ? { label: DEFAULT_ASSISTANT_SIDEBAR_LABEL }
              : {}),
            order: 0,
          }
        : undefined)
    emitStanding(
      profile.id,
      profile,
      effectiveMeta,
      effectiveMeta?.order ?? 100,
      isHumanSelectableProfile(profile, enabledPluginIds),
    )
  }
  for (const pid of orphanProfileIds) {
    const meta = pinMeta.get(pid)
    emitStanding(pid, undefined, meta, meta?.order ?? 200, false)
  }

  return standings.sort((a, b) => a.order - b.order || a.profileId.localeCompare(b.profileId))
}

export function buildNewTopicCandidates(input: AgentStandingsInput): AgentStanding[] {
  const creatable = buildAgentStandings(input).filter((standing) => standing.canCreateConversation)
  const latestRootProfileId =
    input.conversations
      .filter(
        (c) =>
          c.parentConversationId === undefined &&
          !isConversationArchived(c) &&
          (c.ownedBy ?? 'human') === 'human',
      )
      .reduce<ConversationSummary | null>(
        (best, c) =>
          best === null || c.updatedAt > best.updatedAt || (c.updatedAt === best.updatedAt && c.id > best.id)
            ? c
            : best,
        null,
      )?.profileId ?? null
  return [...creatable].sort((a, b) => {
    if (a.profileId === latestRootProfileId) return -1
    if (b.profileId === latestRootProfileId) return 1
    return a.order - b.order || a.profileId.localeCompare(b.profileId)
  })
}

function toSidebarViewItem(
  item: QualifiedUiSpec<SidebarItemSpec>,
  resolved: Extract<ResolvedTarget, { kind: 'screen' }>,
  locale: HelmxLocale,
): SidebarViewItem {
  return {
    key: `${item.pluginId}/${item.spec.id}`,
    pluginId: item.pluginId,
    label: resolveLocalizedText(item.spec.label, locale),
    icon: item.spec.icon ?? 'panel-right',
    order: item.spec.order ?? 100,
    target: resolved,
    badge: item.spec.badge,
  }
}

function collectScreenSidebarItems(
  sidebarItems: Array<QualifiedUiSpec<SidebarItemSpec>>,
  conversations: ConversationSummary[],
  locale: HelmxLocale,
  predicate: (
    item: QualifiedUiSpec<SidebarItemSpec>,
    resolved: Extract<ResolvedTarget, { kind: 'screen' }>,
  ) => boolean,
): SidebarViewItem[] {
  const items: SidebarViewItem[] = []
  for (const item of sidebarItems) {
    const target = item.spec.target
    if (!target) continue
    const resolved = resolveTargetString(target, conversations)
    if (resolved?.kind !== 'screen' || !predicate(item, resolved)) continue
    items.push(toSidebarViewItem(item, resolved, locale))
  }
  return items.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
}

export function extractRailQuickEntries(
  sidebarItems: Array<QualifiedUiSpec<SidebarItemSpec>>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  conversations: ConversationSummary[],
  locale: HelmxLocale,
  sidebarViews?: SidebarViewsPreference,
): SidebarViewItem[] {
  const canonical = buildCanonicalScreenSidebarEntries({
    sidebarItems,
    screens,
    conversations,
    locale,
  })
  return partitionSidebarViewEntries(canonical, sidebarViews).pinned.map((entry) => ({
    key: entry.key,
    pluginId: entry.pluginId,
    label: entry.label,
    icon: entry.icon,
    order: entry.order,
    target: entry.target,
    ...(entry.badge !== undefined ? { badge: entry.badge } : {}),
  }))
}

export function extractSidebarViews(
  sidebarItems: Array<QualifiedUiSpec<SidebarItemSpec>>,
  conversations: ConversationSummary[],
  locale: HelmxLocale,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarViews?: SidebarViewsPreference,
): SidebarViewItem[] {
  const quickKeys =
    screens !== undefined
      ? collectQuickEntryScreenKeys({ sidebarItems, screens }, conversations, undefined, sidebarViews)
      : null
  return collectScreenSidebarItems(
    sidebarItems,
    conversations,
    locale,
    (item, resolved) => {
      const sKey = screenKeyOf(resolved.pluginId, resolved.screenId)
      if (quickKeys !== null) {
        return !isQuickEntryScreenTarget(resolved, quickKeys)
      }
      return !isEffectiveQuickEntry(item, sKey, sidebarViews)
    },
  )
}

export function collectSidebarBadgeDocs(items: ReadonlyArray<SidebarViewItem>): SidebarBadgeDocRef[] {
  const seen = new Set<string>()
  const refs: SidebarBadgeDocRef[] = []
  for (const item of items) {
    if (item.badge === undefined) continue
    const key = `${item.pluginId}/${item.badge.doc}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push({ pluginId: item.pluginId, doc: item.badge.doc })
  }
  return refs
}

export function sidebarBadgeCountLabel(count: number): string {
  return count > 99 ? '99+' : String(count)
}

export function composeSidebarBadgeLabel(
  label: string,
  badge: ResolvedSidebarBadge | null | undefined,
): string {
  return badge != null && badge.summary !== '' ? `${label} · ${badge.summary}` : label
}

const PANE_TAG_LABEL_KEYS: Record<
  NonNullable<SidebarTargetPresence['paneTag']>,
  'shell.paneTag.main' | 'shell.paneTag.split' | 'shell.paneTag.both'
> = {
  Main: 'shell.paneTag.main',
  Split: 'shell.paneTag.split',
  'Main·Split': 'shell.paneTag.both',
}

export function sidebarPaneTagLabel(
  paneTag: NonNullable<SidebarTargetPresence['paneTag']>,
  t: WebMessageTranslator,
): string {
  return t(PANE_TAG_LABEL_KEYS[paneTag])
}

export function presenceNavClassSuffix(presence: SidebarTargetPresence): string {
  const stateClass = presence.active
    ? ' nav-item-active'
    : presence.splitSecondary
      ? ' nav-item-split'
      : ''
  return `${stateClass}${presence.focused ? ' nav-item-focused' : ''}`
}

export function resolveSidebarTargetPresence(
  store: Pick<HelmxStoreValue, 'primaryTarget' | 'rightTarget' | 'focusedPanel'> & { rightOpen?: boolean },
  matches: (target: ResolvedTarget) => boolean,
): SidebarTargetPresence {
  const inPrimary = matches(store.primaryTarget)
  if (store.rightTarget === null) {
    return {
      inPrimary,
      inSplit: false,
      active: inPrimary,
      splitSecondary: false,
      focused: false,
      paneTag: null,
    }
  }
  const inSplit = matches(store.rightTarget)
  const focusedPanel = resolveFocusedPanel(store.focusedPanel ?? 'primary', store.rightOpen ?? true)
  const focused = (focusedPanel === 'primary' && inPrimary) || (focusedPanel === 'split' && inSplit)
  return {
    inPrimary,
    inSplit,
    active: focused,
    splitSecondary: !focused && (inPrimary || inSplit),
    focused,
    paneTag: inPrimary && inSplit ? 'Main·Split' : inPrimary ? 'Main' : inSplit ? 'Split' : null,
  }
}

export function getConversationPresence(
  store: Pick<HelmxStoreValue, 'primaryTarget' | 'rightTarget' | 'focusedPanel'> & { rightOpen?: boolean },
  convId: number,
): SidebarTargetPresence {
  return resolveSidebarTargetPresence(
    store,
    (t) => t.kind === 'conversation' && t.conversationId === convId,
  )
}

export function activeConversationIdsOf(
  store: Pick<HelmxStoreValue, 'primaryTarget' | 'rightTarget'>,
): Set<number> {
  const ids = new Set<number>()
  if (store.primaryTarget.kind === 'conversation') ids.add(store.primaryTarget.conversationId)
  if (store.rightTarget?.kind === 'conversation') ids.add(store.rightTarget.conversationId)
  return ids
}

export function openAgentStandby(
  store: Pick<HelmxStoreValue, 'openTarget'>,
  profileId: string,
  onNavigate?: () => void,
): void {
  store.openTarget({ kind: 'agent', profileId })
  onNavigate?.()
}

export function shouldSkipNavRowClick(target: EventTarget | null, rowElement: HTMLElement): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  const interactive = target.closest(
    'button, a, input, select, textarea, [role="button"], [role="menuitem"], [role="checkbox"]',
  )
  return interactive !== null && interactive !== rowElement
}

export function isPinnedOpenClickEvent(event: {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
}

/** Whether a mouse click explicitly requests opening the target in the right split stage (`Shift+Click`). */
export function isSplitOpenClickEvent(event: {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}): boolean {
  return event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
}

export function resolveSidebarTabTarget(
  baseTarget: ResolvedTarget,
  workspaceTabs: WorkspaceTabsControllerState | undefined,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): ResolvedTarget {
  if (workspaceTabs === undefined || workspaceTabs.strip.tabs.length === 0) return baseTarget

  if (baseTarget.kind === 'screen') {
    const openKeySet = new Set(workspaceTabs.strip.tabs.map((tab) => tab.key))
    const orderedKeys = new Set<string>([
      ...workspaceTabs.strip.mru.filter((k) => openKeySet.has(k)),
      ...workspaceTabs.strip.tabs.map((tab) => tab.key),
    ])
    for (const key of orderedKeys) {
      const saved = resolveWorkspaceTabTarget(workspaceTabs, key)
      if (saved !== null && matchesScreenEntryTarget(saved, baseTarget)) return saved
    }
    return baseTarget
  }

  const tabKey = targetToWorkspaceTabKey(baseTarget, screens)
  if (workspaceTabs.strip.tabs.some((tab) => tab.key === tabKey)) {
    const saved = resolveWorkspaceTabTarget(workspaceTabs, tabKey)
    if (
      saved !== null &&
      (CENTER_TARGETS as readonly string[]).includes(baseTarget.kind) &&
      saved.kind === baseTarget.kind
    ) {
      return saved
    }
  }
  return baseTarget
}
