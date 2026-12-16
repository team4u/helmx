import { isPinnedOpenClick, isSplitOpenClick } from '@helmx/ui'
import {
  resolveLocalizedText,
  type ConversationDetail,
  type ConversationLive,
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
import { formatFullTimestamp, summarizeSingleLine } from '../lib/format.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import { collectQuickEntryScreenKeys, isQuickEntryScreenTarget, matchesScreenEntryTarget } from '../lib/space-navigation.js'
import { CENTER_TARGETS, resolveTargetString, type HelmxStoreValue, type QualifiedUiSpec, type ResolvedTarget } from '../lib/types.js'
import type { OverviewCard } from '../overview/overview-model.js'
import { overviewProjectKey } from '../overview/project-path-model.js'
import { collectEnabledPluginIds, isHumanSelectableProfile, isProfileVisible } from './conversation-status-model.js'
import { buildCanonicalScreenSidebarEntries, isEffectiveQuickEntry, partitionSidebarViewEntries, screenKeyOf } from './rail-views-preference.js'
import {
  SIDEBAR_BADGE_STATUS_TONE,
  resolveScreenActivitySource,
  resolveSidebarBadgeStatusTone,
  resolveSidebarItemBadge,
  resolveSidebarViewBadge,
  type ResolvedSidebarBadge,
} from './screen-status-model.js'
import { resolveWorkspaceTabTarget, targetToWorkspaceTabKey, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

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
  'primaryTarget' | 'rightTarget' | 'rightOpen' | 'focusedPanel' | 'conversations' | 'profiles' | 'plugins' | 'groupedUi' | 'locale' | 'openTarget' | 'pushNotice'
> & { uiPreferences?: UiPreferences }

export type SidebarDateBucket = 'today' | 'yesterday' | 'earlier'

export interface ConversationHoverPreviewData {
  title: string
  idText: string
  pinned: boolean
  statusText: string
  profileLabel: string
  nodeLabel: string
  modelText: string
  cwd: string
  subCountText?: string
  turnsText?: string
  updatedText: string
  snippetText: string
}

export type LocateConversationResolution =
  | { kind: 'none' }
  | { kind: 'archived'; conversationId: number }
  | { kind: 'automated'; conversationId: number }
  | { kind: 'locate'; targetId: number; rootId: number; groupKey: string | null; needsClearSearch: boolean; needsUncollapseGroup: boolean; needsExpandTree: boolean }

export { SIDEBAR_BADGE_STATUS_TONE, resolveSidebarBadgeStatusTone, resolveSidebarItemBadge, resolveSidebarViewBadge, type ResolvedSidebarBadge }

export function partitionSidebarUi(sidebarItems: Array<QualifiedUiSpec<SidebarItemSpec>>): SidebarPartition {
  const pinnedProfileIds = new Set<string>()
  const pinnedConversationIds = new Set<number>()
  for (const item of sidebarItems) {
    const target = item.spec.target
    if (!target) continue
    if (target.startsWith('conversation:profile:')) {
      const pid = target.slice(21).trim()
      if (pid) pinnedProfileIds.add(pid)
    } else if (target.startsWith('conversation:')) {
      const rest = target.slice(13).trim()
      if (rest.startsWith('profile:') || rest.startsWith('tag:')) continue
      const id = Number(rest)
      if (Number.isInteger(id) && id > 0) pinnedConversationIds.add(id)
    }
  }
  return { pinnedProfileIds, pinnedConversationIds }
}

export const isConversationArchivable = (c: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy' | 'tags'>): boolean =>
  c.parentConversationId === undefined && (c.ownedBy ?? 'human') === 'human'

export const isConversationPinnable = (c: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'>): boolean =>
  c.parentConversationId === undefined && (c.ownedBy ?? 'human') === 'human'

export const isConversationRenamable = (c: Pick<ConversationSummary, 'ownedBy'>): boolean => (c.ownedBy ?? 'human') === 'human'

export function resolveDateBucket(timestampMs: number, nowMs = Date.now()): SidebarDateBucket {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'earlier'
  const now = new Date(nowMs)
  if (timestampMs >= new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) return 'today'
  if (timestampMs >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()) return 'yesterday'
  return 'earlier'
}

function extractEntryText(entry: ConversationDetail['entries'][number]): string {
  if (entry.kind === 'helmx.input' && entry.data && typeof entry.data === 'object') {
    const text = (entry.data as { text?: unknown }).text
    if (typeof text === 'string' && text.trim()) return text
  }
  if (!Array.isArray(entry.model)) return ''
  let out = ''
  for (const msg of entry.model) {
    if (!msg || typeof msg !== 'object') continue
    const { role, content } = msg as { role?: unknown; content?: unknown }
    if (role !== 'assistant' && role !== 'user') continue
    if (typeof content === 'string') out += content
    else if (Array.isArray(content)) {
      for (const b of content) {
        if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string') {
          out += (b as { text: string }).text
        }
      }
    }
  }
  return out
}

export function extractCachedConversationSnippet(detail: ConversationDetail | undefined, live: ConversationLive | undefined): string {
  if (live?.text.trim()) return summarizeSingleLine(live.text, 110)
  const entries = detail?.entries
  if (!entries?.length) return ''
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!
    if (e.kind === 'pi.system') continue
    const snippet = summarizeSingleLine(extractEntryText(e), 110)
    if (snippet) return snippet
  }
  return ''
}

export function buildConversationHoverPreview(input: {
  card: OverviewCard
  statusText: string
  detail?: ConversationDetail
  live?: ConversationLive
  t: WebMessageTranslator
}): ConversationHoverPreviewData {
  const { card, statusText, detail, live, t } = input
  const conv = card.root
  const baseModel = conv.effectiveModelRef || conv.model || ''
  const thinking = conv.thinkingLevel && conv.thinkingLevel !== 'off' ? conv.thinkingLevel : ''
  const subCount = card.descendants.length
  return {
    title: conv.title.trim() || t('shell.conversationFallback', { id: conv.id }),
    idText: `#${conv.id}`,
    pinned: Boolean(conv.pinned),
    statusText,
    profileLabel: card.profileLabel,
    // 本机是默认执行节点，不作为常驻信息重复；仅远程节点可见
    nodeLabel: conv.nodeId && conv.nodeId !== 'local' ? `@${conv.nodeId}` : '',
    modelText: baseModel && thinking ? `${baseModel} (${thinking})` : baseModel,
    cwd: overviewProjectKey(conv),
    ...(subCount > 0 ? { subCountText: t('shell.sidebar.previewSubCount', { count: subCount }) } : {}),
    ...(conv.completionSeq > 0 ? { turnsText: t('shell.sidebar.previewTurns', { count: conv.completionSeq }) } : {}),
    updatedText: formatFullTimestamp(conv.updatedAt),
    snippetText: extractCachedConversationSnippet(detail, live),
  }
}

export function resolveLocateConversationTarget(input: {
  activeConversationIds: ReadonlySet<number>
  focusedConversationId: number | null
  allCards: ReadonlyArray<OverviewCard>
  groups: ReadonlyArray<{ key: string; cards: ReadonlyArray<OverviewCard> }>
  collapsedKeys: ReadonlySet<string>
  expandedCardIds: ReadonlySet<number>
  searchActive: boolean
  conversations: ReadonlyArray<ConversationSummary>
}): LocateConversationResolution {
  const candidateId =
    input.focusedConversationId !== null && input.activeConversationIds.has(input.focusedConversationId)
      ? input.focusedConversationId
      : input.activeConversationIds.values().next().value
  if (candidateId === undefined) return { kind: 'none' }

  const byId = new Map(input.conversations.map((c) => [c.id, c] as const))
  const targetConv = byId.get(candidateId)
  if (targetConv) {
    let cur: ConversationSummary | undefined = targetConv
    const seen = new Set<number>()
    while (cur?.parentConversationId !== undefined && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = byId.get(cur.parentConversationId)
    }
    const rootConv = cur ?? targetConv
    if (isConversationArchived(rootConv)) return { kind: 'archived', conversationId: candidateId }
    if (rootConv.ownedBy === 'helmx') return { kind: 'automated', conversationId: candidateId }
  }

  const owningCard = input.allCards.find((c) => c.root.id === candidateId || c.memberIds.includes(candidateId))
  if (!owningCard) return { kind: 'none' }
  const renderedGroup = input.groups.find((g) => g.cards.some((c) => c.root.id === owningCard.root.id))
  const groupKey = renderedGroup?.key ?? null
  return {
    kind: 'locate',
    targetId: candidateId,
    rootId: owningCard.root.id,
    groupKey,
    needsClearSearch: input.searchActive && renderedGroup === undefined,
    needsUncollapseGroup: groupKey !== null && input.collapsedKeys.has(groupKey),
    needsExpandTree: candidateId !== owningCard.root.id && !input.expandedCardIds.has(owningCard.root.id),
  }
}

export function resolveShiftRangeIds(
  orderedIds: ReadonlyArray<number>,
  anchorId: number | null,
  targetId: number,
  selectableIds: ReadonlySet<number>,
): number[] {
  if (!selectableIds.has(targetId)) return []
  if (anchorId === null) return [targetId]
  const startIdx = orderedIds.indexOf(anchorId)
  const endIdx = orderedIds.indexOf(targetId)
  if (startIdx < 0 || endIdx < 0) return [targetId]
  const out: number[] = []
  for (let i = Math.min(startIdx, endIdx); i <= Math.max(startIdx, endIdx); i++) {
    if (selectableIds.has(orderedIds[i]!)) out.push(orderedIds[i]!)
  }
  return out
}

export const isConversationBulkDeletable = (
  c: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy' | 'tags' | 'status'>,
): boolean => c.parentConversationId === undefined && ((c.ownedBy ?? 'human') === 'human' || (c.status !== 'working' && c.status !== 'blocked'))

export const isConversationBulkSelectable = (c: ConversationSummary): boolean =>
  isConversationArchivable(c) || isConversationBulkDeletable(c)

export const isConversationDeletable = (
  c: Pick<ConversationSummary, 'id' | 'ownedBy'> & { status?: ConversationSummary['status'] },
): boolean => (c.ownedBy ?? 'human') === 'human' || (c.status !== undefined && c.status !== 'working' && c.status !== 'blocked')

export function buildAgentStandings(input: AgentStandingsInput): AgentStanding[] {
  const { profiles, conversations, plugins, sidebarItems = [], locale } = input
  const enabled = collectEnabledPluginIds(plugins)
  const partition = partitionSidebarUi(sidebarItems)
  const visibleProfiles = profiles.filter((p) => isProfileVisible(p, enabled))
  const visibleIds = new Set(visibleProfiles.map((p) => p.id))
  const knownIds = new Set(profiles.map((p) => p.id))

  const pinMeta = new Map<string, { label?: LocalizedText; order?: number }>()
  const convById = new Map(conversations.map((c) => [c.id, c] as const))
  for (const item of sidebarItems) {
    const t = item.spec.target
    if (!t) continue
    let pid: string | null = null
    if (t.startsWith('conversation:profile:')) pid = t.slice(21).trim() || null
    else if (t.startsWith('conversation:')) {
      const rest = t.slice(13).trim()
      if (/^\d+$/.test(rest)) pid = convById.get(Number(rest))?.profileId ?? null
    }
    if (pid && !pinMeta.has(pid)) pinMeta.set(pid, { label: item.spec.label, order: item.spec.order })
  }

  const byProfile = new Map<string, ConversationSummary[]>()
  const orphanIds = new Set<string>()
  for (const c of conversations) {
    if (c.parentConversationId !== undefined || isConversationArchived(c)) continue
    const isHuman = (c.ownedBy ?? 'human') === 'human'
    if (!isHuman && !(visibleIds.has(c.profileId) && (c.ownedBy === 'helmx' || partition.pinnedConversationIds.has(c.id) || partition.pinnedProfileIds.has(c.profileId)))) continue
    const list = byProfile.get(c.profileId)
    if (list) list.push(c)
    else byProfile.set(c.profileId, [c])
    if (isHuman && !visibleIds.has(c.profileId) && !knownIds.has(c.profileId)) orphanIds.add(c.profileId)
  }

  const tier = (c: ConversationSummary) => (c.ownedBy === 'helmx' ? 1 : partition.pinnedConversationIds.has(c.id) ? 2 : 3)
  const standings: AgentStanding[] = []
  const emit = (profileId: string, profile: Profile | undefined, meta: { label?: LocalizedText; order?: number } | undefined, order: number, canCreate: boolean) => {
    const sorted = [...(byProfile.get(profileId) ?? [])].sort((a, b) => tier(a) - tier(b) || b.createdAt - a.createdAt || b.id - a.id)
    standings.push({
      profileId,
      label: (meta?.label !== undefined ? resolveLocalizedText(meta.label, locale) : '') || profile?.name || profileId,
      order,
      canCreateConversation: canCreate,
      conversations: sorted,
      primaryConversation: sorted[0] ?? null,
    })
  }
  for (const p of visibleProfiles) {
    const meta =
      pinMeta.get(p.id) ??
      (p.id === 'assistant' ? { ...(!p.name || p.name === 'Personal Assistant' ? { label: DEFAULT_ASSISTANT_SIDEBAR_LABEL } : {}), order: 0 } : undefined)
    emit(p.id, p, meta, meta?.order ?? 100, isHumanSelectableProfile(p, enabled))
  }
  for (const pid of orphanIds) {
    const meta = pinMeta.get(pid)
    emit(pid, undefined, meta, meta?.order ?? 200, false)
  }
  return standings.sort((a, b) => a.order - b.order || a.profileId.localeCompare(b.profileId))
}

export function buildNewTopicCandidates(input: AgentStandingsInput): AgentStanding[] {
  const creatable = buildAgentStandings(input).filter((s) => s.canCreateConversation)
  const latestRootProfileId =
    input.conversations
      .filter((c) => c.parentConversationId === undefined && !isConversationArchived(c) && (c.ownedBy ?? 'human') === 'human')
      .reduce<ConversationSummary | null>((best, c) => (!best || c.updatedAt > best.updatedAt || (c.updatedAt === best.updatedAt && c.id > best.id) ? c : best), null)
      ?.profileId ?? null
  return [...creatable].sort((a, b) =>
    a.profileId === latestRootProfileId ? -1 : b.profileId === latestRootProfileId ? 1 : a.order - b.order || a.profileId.localeCompare(b.profileId),
  )
}

export function extractRailQuickEntries(
  sidebarItems: Array<QualifiedUiSpec<SidebarItemSpec>>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  conversations: ConversationSummary[],
  locale: HelmxLocale,
  sidebarViews?: SidebarViewsPreference,
): SidebarViewItem[] {
  const canonical = buildCanonicalScreenSidebarEntries({ sidebarItems, screens, conversations, locale })
  return partitionSidebarViewEntries(canonical, sidebarViews).pinned.map(({ key, pluginId, label, icon, order, target, badge }) => ({
    key,
    pluginId,
    label,
    icon,
    order,
    target,
    ...(badge !== undefined ? { badge } : {}),
  }))
}

export function extractSidebarViews(
  sidebarItems: Array<QualifiedUiSpec<SidebarItemSpec>>,
  conversations: ConversationSummary[],
  locale: HelmxLocale,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarViews?: SidebarViewsPreference,
): SidebarViewItem[] {
  const quickKeys = screens ? collectQuickEntryScreenKeys({ sidebarItems, screens }, conversations, undefined, sidebarViews) : null
  const items: SidebarViewItem[] = []
  for (const item of sidebarItems) {
    if (!item.spec.target) continue
    const resolved = resolveTargetString(item.spec.target, conversations)
    if (resolved?.kind !== 'screen') continue
    const isQuick = quickKeys ? isQuickEntryScreenTarget(resolved, quickKeys) : isEffectiveQuickEntry(item, screenKeyOf(resolved.pluginId, resolved.screenId), sidebarViews)
    if (!isQuick) {
      items.push({
        key: `${item.pluginId}/${item.spec.id}`,
        pluginId: item.pluginId,
        label: resolveLocalizedText(item.spec.label, locale),
        icon: item.spec.icon ?? 'panel-right',
        order: item.spec.order ?? 100,
        target: resolved,
        badge: item.spec.badge,
      })
    }
  }
  return items.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
}

export function collectSidebarBadgeDocs(items: ReadonlyArray<SidebarViewItem>, screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>): SidebarBadgeDocRef[] {
  const screenByCoord = new Map((screens ?? []).map((s) => [`${s.pluginId}/${s.spec.id}`, s] as const))
  const seen = new Set<string>()
  const refs: SidebarBadgeDocRef[] = []
  const push = (pluginId: string, doc: string) => {
    const key = `${pluginId}/${doc}`
    if (!seen.has(key)) {
      seen.add(key)
      refs.push({ pluginId, doc })
    }
  }
  for (const item of items) {
    if (item.badge) push(item.pluginId, item.badge.doc)
    if (item.target.kind !== 'screen') continue
    const screen = screenByCoord.get(`${item.target.pluginId}/${item.target.screenId}`)
    const src = screen ? resolveScreenActivitySource(screen.spec) : null
    if (screen && src) push(screen.pluginId, src.doc)
  }
  return refs
}

export const sidebarBadgeCountLabel = (count: number): string => (count > 99 ? '99+' : String(count))
export const composeSidebarBadgeLabel = (label: string, badge: ResolvedSidebarBadge | null | undefined): string =>
  badge?.summary ? `${label} · ${badge.summary}` : label

const PANE_TAG_KEYS = { Main: 'shell.paneTag.main', Split: 'shell.paneTag.split', 'Main·Split': 'shell.paneTag.both' } as const
export const sidebarPaneTagLabel = (paneTag: NonNullable<SidebarTargetPresence['paneTag']>, t: WebMessageTranslator): string => t(PANE_TAG_KEYS[paneTag])

export const presenceNavClassSuffix = (p: SidebarTargetPresence): string =>
  `${p.active ? ' nav-item-active' : p.splitSecondary ? ' nav-item-split' : ''}${p.focused ? ' nav-item-focused' : ''}`

export function resolveSidebarTargetPresence(
  store: Pick<HelmxStoreValue, 'primaryTarget' | 'rightTarget' | 'focusedPanel'> & { rightOpen?: boolean },
  matches: (target: ResolvedTarget) => boolean,
): SidebarTargetPresence {
  const inPrimary = matches(store.primaryTarget)
  if (store.rightTarget === null) return { inPrimary, inSplit: false, active: inPrimary, splitSecondary: false, focused: false, paneTag: null }
  const inSplit = matches(store.rightTarget)
  const panel = resolveFocusedPanel(store.focusedPanel ?? 'primary', store.rightOpen ?? true)
  const focused = (panel === 'primary' && inPrimary) || (panel === 'split' && inSplit)
  return {
    inPrimary,
    inSplit,
    active: focused,
    splitSecondary: !focused && (inPrimary || inSplit),
    focused,
    paneTag: inPrimary && inSplit ? 'Main·Split' : inPrimary ? 'Main' : inSplit ? 'Split' : null,
  }
}

export const getConversationPresence = (
  store: Pick<HelmxStoreValue, 'primaryTarget' | 'rightTarget' | 'focusedPanel'> & { rightOpen?: boolean },
  convId: number,
): SidebarTargetPresence => resolveSidebarTargetPresence(store, (t) => t.kind === 'conversation' && t.conversationId === convId)

export function activeConversationIdsOf(store: Pick<HelmxStoreValue, 'primaryTarget' | 'rightTarget'>): Set<number> {
  const ids = new Set<number>()
  if (store.primaryTarget.kind === 'conversation') ids.add(store.primaryTarget.conversationId)
  if (store.rightTarget?.kind === 'conversation') ids.add(store.rightTarget.conversationId)
  return ids
}

export function openAgentStandby(store: Pick<HelmxStoreValue, 'openTarget'>, profileId: string, onNavigate?: () => void): void {
  store.openTarget({ kind: 'agent', profileId })
  onNavigate?.()
}

export function shouldSkipNavRowClick(target: EventTarget | null, rowElement: HTMLElement): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  const interactive = target.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"], [role="checkbox"]')
  return interactive !== null && interactive !== rowElement
}

export const isPinnedOpenClickEvent = (e: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean => isPinnedOpenClick(e)
export const isSplitOpenClickEvent = (e: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean => isSplitOpenClick(e)

export function resolveSidebarTabTarget(
  baseTarget: ResolvedTarget,
  workspaceTabs: WorkspaceTabsControllerState | undefined,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): ResolvedTarget {
  if (!workspaceTabs?.strip.tabs.length) return baseTarget
  if (baseTarget.kind === 'screen') {
    const openKeys = new Set(workspaceTabs.strip.tabs.map((t) => t.key))
    for (const key of new Set([...workspaceTabs.strip.mru.filter((k) => openKeys.has(k)), ...openKeys])) {
      const saved = resolveWorkspaceTabTarget(workspaceTabs, key)
      if (saved && matchesScreenEntryTarget(saved, baseTarget)) return saved
    }
    return baseTarget
  }
  const tabKey = targetToWorkspaceTabKey(baseTarget, screens)
  if (workspaceTabs.strip.tabs.some((t) => t.key === tabKey)) {
    const saved = resolveWorkspaceTabTarget(workspaceTabs, tabKey)
    if (saved && (CENTER_TARGETS as readonly string[]).includes(baseTarget.kind) && saved.kind === baseTarget.kind) return saved
  }
  return baseTarget
}
