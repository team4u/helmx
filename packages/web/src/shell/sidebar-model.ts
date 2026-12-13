/**
 * 侧栏「智能体站位」、视图入口分流与分屏在场推导纯函数（零 React 依赖）。
 */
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
import type { OverviewCard } from '../overview/overview-model.js'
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

export function isConversationPinnable(
  conv: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'>,
): boolean {
  return conv.parentConversationId === undefined && (conv.ownedBy ?? 'human') === 'human'
}

export function isConversationRenamable(
  conv: Pick<ConversationSummary, 'ownedBy'>,
): boolean {
  return (conv.ownedBy ?? 'human') === 'human'
}

export type SidebarDateBucket = 'today' | 'yesterday' | 'earlier'

export function normalizeProjectPath(cwd: string | undefined): string {
  const trimmed = (cwd ?? '').trim()
  if (trimmed === '') return ''
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:/`
  }
  const stripped = trimmed.replace(/[\\/]+$/, '')
  return stripped === '' ? '/' : stripped
}

function splitProjectSegments(normalizedPath: string): string[] {
  if (normalizedPath === '' || normalizedPath === '/') return []
  return normalizedPath.split(/[\\/]+/).filter(Boolean)
}

export function buildProjectDisplayLabels(
  normalizedPaths: ReadonlyArray<string>,
  emptyLabel: string,
): Map<string, string> {
  const unique = [...new Set(normalizedPaths)]
  const baseByPath = new Map<string, string>()
  const counts = new Map<string, number>()

  for (const p of unique) {
    if (p === '') {
      baseByPath.set(p, emptyLabel)
      continue
    }
    const segs = splitProjectSegments(p)
    const base = segs.length > 0 ? segs[segs.length - 1]! : p
    baseByPath.set(p, base)
    counts.set(base, (counts.get(base) ?? 0) + 1)
  }

  const out = new Map<string, string>()
  for (const p of unique) {
    const base = baseByPath.get(p) ?? p
    if (p === '' || (counts.get(base) ?? 0) <= 1) {
      out.set(p, base)
      continue
    }
    const segs = splitProjectSegments(p)
    out.set(p, segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : p)
  }
  return out
}

export function resolveDateBucket(timestampMs: number, nowMs = Date.now()): SidebarDateBucket {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'earlier'
  const now = new Date(nowMs)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (timestampMs >= startOfToday) return 'today'
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()
  if (timestampMs >= startOfYesterday) return 'yesterday'
  return 'earlier'
}

function extractEntryText(entry: ConversationDetail['entries'][number]): string {
  if (entry.kind === 'helmx.input' && entry.data !== null && typeof entry.data === 'object') {
    const text = (entry.data as { text?: unknown }).text
    if (typeof text === 'string' && text.trim() !== '') return text
  }
  if (!Array.isArray(entry.model)) return ''
  let text = ''
  for (const msg of entry.model) {
    if (msg === null || typeof msg !== 'object') continue
    const role = (msg as { role?: unknown }).role
    if (role !== 'assistant' && role !== 'user') continue
    const content = (msg as { content?: unknown }).content
    if (typeof content === 'string') {
      text += content
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (
          block !== null &&
          typeof block === 'object' &&
          (block as { type?: unknown }).type === 'text' &&
          typeof (block as { text?: unknown }).text === 'string'
        ) {
          text += (block as { text: string }).text
        }
      }
    }
  }
  return text
}

export function extractCachedConversationSnippet(
  detail: ConversationDetail | undefined,
  live: ConversationLive | undefined,
): string {
  if (live !== undefined && live.text.trim() !== '') {
    return summarizeSingleLine(live.text, 110)
  }
  const entries = detail?.entries
  if (entries === undefined || entries.length === 0) return ''
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.kind === 'pi.system') continue
    const snippet = summarizeSingleLine(extractEntryText(entry), 110)
    if (snippet !== '') return snippet
  }
  return ''
}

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

export function buildConversationHoverPreview(input: {
  card: OverviewCard
  statusText: string
  detail?: ConversationDetail
  live?: ConversationLive
  t: WebMessageTranslator
}): ConversationHoverPreviewData {
  const { card, statusText, detail, live, t } = input
  const conv = card.root
  const title = conv.title.trim() || t('shell.conversationFallback', { id: conv.id })
  const baseModel = conv.effectiveModelRef || conv.model || ''
  const thinking = conv.thinkingLevel && conv.thinkingLevel !== 'off' ? conv.thinkingLevel : ''
  const modelText = baseModel !== '' && thinking !== '' ? `${baseModel} (${thinking})` : baseModel
  const nodeLabel =
    conv.nodeId !== undefined && conv.nodeId !== '' && conv.nodeId !== 'local'
      ? `@${conv.nodeId}`
      : t('shell.overview.localNode')
  const subCount = card.descendants.length
  const subCountText =
    subCount > 0 ? t('shell.sidebar.previewSubCount', { count: subCount }) : undefined
  const turnsText =
    conv.completionSeq > 0 ? t('shell.sidebar.previewTurns', { count: conv.completionSeq }) : undefined

  return {
    title,
    idText: `#${conv.id}`,
    pinned: Boolean(conv.pinned),
    statusText,
    profileLabel: card.profileLabel,
    nodeLabel,
    modelText,
    cwd: normalizeProjectPath(conv.cwd),
    ...(subCountText !== undefined ? { subCountText } : {}),
    ...(turnsText !== undefined ? { turnsText } : {}),
    updatedText: formatFullTimestamp(conv.updatedAt),
    snippetText: extractCachedConversationSnippet(detail, live),
  }
}

export type LocateConversationResolution =
  | { kind: 'none' }
  | { kind: 'archived'; conversationId: number }
  | { kind: 'automated'; conversationId: number }
  | {
      kind: 'locate'
      targetId: number
      rootId: number
      groupKey: string | null
      needsClearSearch: boolean
      needsUncollapseGroup: boolean
      needsExpandTree: boolean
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
  if (targetConv !== undefined) {
    // Walk to root in case a child of an archived/automated root is open.
    let cur: ConversationSummary | undefined = targetConv
    const seen = new Set<number>()
    while (cur?.parentConversationId !== undefined && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = byId.get(cur.parentConversationId)
    }
    const rootConv = cur ?? targetConv
    if (isConversationArchived(rootConv)) {
      return { kind: 'archived', conversationId: candidateId }
    }
    if (rootConv.ownedBy === 'helmx') {
      return { kind: 'automated', conversationId: candidateId }
    }
  }

  const owningCard = input.allCards.find(
    (c) => c.root.id === candidateId || c.memberIds.includes(candidateId),
  )
  if (owningCard === undefined) return { kind: 'none' }

  const renderedGroup = input.groups.find((g) => g.cards.some((c) => c.root.id === owningCard.root.id))
  const needsClearSearch = input.searchActive && renderedGroup === undefined
  const groupKey = renderedGroup?.key ?? null
  const needsUncollapseGroup = groupKey !== null && input.collapsedKeys.has(groupKey)
  const needsExpandTree =
    candidateId !== owningCard.root.id && !input.expandedCardIds.has(owningCard.root.id)

  return {
    kind: 'locate',
    targetId: candidateId,
    rootId: owningCard.root.id,
    groupKey,
    needsClearSearch,
    needsUncollapseGroup,
    needsExpandTree,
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
  const lo = Math.min(startIdx, endIdx)
  const hi = Math.max(startIdx, endIdx)
  const result: number[] = []
  for (let i = lo; i <= hi; i++) {
    const id = orderedIds[i]!
    if (selectableIds.has(id)) result.push(id)
  }
  return result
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
  return isPinnedOpenClick(event)
}

/** Whether a mouse click explicitly requests opening the target in the right split stage (`Shift+Click`). */
export function isSplitOpenClickEvent(event: {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}): boolean {
  return isSplitOpenClick(event)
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
