import type { ConversationSummary, ConversationTracking, Profile } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import { readStorageItem, writeStorageItem, type StorageReader, type StorageWriter } from '../lib/storage.js'
import { collectAttentionTrees, composeHonestTreeSummary, type AttentionBucket } from '../shell/attention-model.js'
import { collectEnabledPluginIds, isProfileVisible, type ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { resolveDateBucket, type AgentStanding, type SidebarDateBucket } from '../shell/sidebar-model.js'
import { conversationGroupMatchesQuery, conversationScopeKey, isConversationGroupKey, type ConversationDirectory, type ConversationGroupKey, type ConversationScope } from './conversation-groups.js'
import { overviewProjectKey, overviewProjectLabel } from './project-path-model.js'

export { overviewProjectKey, overviewProjectLabel } from './project-path-model.js'
export * from './overview-timing.js'
export * from './conversation-item-model.js'
export * from './overview-actions-model.js'

export type OverviewCardBucket = AttentionBucket | 'quiet' | 'archived'
export type OverviewBucketFilter = 'all' | AttentionBucket | 'archived'
export type OverviewSourceFilter = 'human' | 'automated' | 'all'
export type OverviewGroupBy = ConversationGroupKey | 'status' | 'profile' | 'node' | 'project'
export type SidebarGroupBy = OverviewGroupBy | 'date'

export function conversationGroupOptions(directories: readonly ConversationDirectory[], t: WebMessageTranslator, sidebar = false) {
  const options: Array<{ value: SidebarGroupBy; label: string; icon: string }> = [
    { value: 'status', label: t('shell.overview.groupByStatus'), icon: 'activity' },
    ...directories.map((d) => ({ value: d.key, label: t('shell.scope.by', { name: d.label }), icon: d.icon })),
    { value: 'project', label: t('shell.overview.groupByProject'), icon: 'folder' },
  ]
  if (sidebar) options.push({ value: 'date', label: t('shell.sidebar.groupByDate'), icon: 'clock' })
  options.push(
    { value: 'profile', label: t('shell.overview.groupByProfile'), icon: 'bot' },
    { value: 'node', label: t('shell.overview.groupByNode'), icon: 'server' },
  )
  return options
}

export interface OverviewCardGroup {
  key: string
  kind: 'bucket' | 'profile' | 'node' | 'project' | 'linked'
  bucket?: OverviewCardBucket
  nodeId?: string
  projectKey?: string
  label: string
  cards: OverviewCard[]
}

export interface OverviewDescendant {
  conv: ConversationSummary
  backgroundActive: boolean
  direct?: boolean
  subtreeActiveCount?: number
  subtreeErrorCount?: number
  subtreeWaitingCount?: number
  subtreeDescendantCount?: number
  subtreeConversationIds?: number[]
}

export interface OverviewCard {
  root: ConversationSummary
  bucket: OverviewCardBucket
  hasWaiting: boolean
  hasError: boolean
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
  activeDescendantCount: number
  targetConversationId: number
  profileLabel: string
  summaryText: string
  automated: boolean
  memberIds: number[]
  errorMembers: ConversationSummary[]
  waitingMembers: ConversationSummary[]
  descendants: OverviewDescendant[]
  directDescendants: OverviewDescendant[]
  hiddenDescendantCount: number
}

export interface OverviewCardFilter {
  bucket: OverviewBucketFilter
  profileId: string
  nodeId: string
  project?: string
  source?: OverviewSourceFilter
  query?: string
  directories?: readonly ConversationDirectory[]
}

export interface OverviewFilterState {
  bucket: OverviewBucketFilter
  profileId: string
  nodeId: string
  project: string
  source: OverviewSourceFilter
  query: string
  groupBy: OverviewGroupBy
}

export interface SidebarWorkingSetGroup extends Omit<OverviewCardGroup, 'kind'> {
  kind: OverviewCardGroup['kind'] | 'main' | 'pinned' | 'date'
  profileId?: string
  canCreateConversation?: boolean
  dateBucket?: SidebarDateBucket
  totalGroupCount: number
}

export interface SidebarGroupedWorkingSet {
  groups: SidebarWorkingSetGroup[]
  totalRootCount: number
  omittedQuietCount: number
  searchActive: boolean
}

export interface SidebarOverviewDescendantsSlice {
  visible: OverviewDescendant[]
  hiddenCount: number
  hasCollapsibleQuiet: boolean
}

export const OVERVIEW_DESCENDANT_LIMIT = 5
export const SIDEBAR_DESCENDANT_AUTO_LIMIT = 3
export const SIDEBAR_RECENT_QUIET_LIMIT = 8
export const SIDEBAR_PER_GROUP_QUIET_LIMIT = 5
export const SIDEBAR_GROUP_BY_STORAGE_KEY = 'helmx:sidebar-group-by'
export const OVERVIEW_FILTER_PARAM_KEYS = ['bucket', 'profile', 'node', 'project', 'source', 'q', 'group', 'scope'] as const
export type OverviewFilterParamKey = (typeof OVERVIEW_FILTER_PARAM_KEYS)[number]

const ORDERED_BUCKETS: readonly OverviewCardBucket[] = ['needs_attention', 'unread_done', 'running', 'quiet', 'archived']
const CARD_BUCKET_ORDER: Record<OverviewCardBucket, number> = { needs_attention: 0, unread_done: 1, running: 2, quiet: 3, archived: 4 }
const BUCKET_LABEL_KEYS: Record<OverviewCardBucket, WebMessageKey> = {
  needs_attention: 'status.needsAttention',
  running: 'shell.overview.sectionRunning',
  unread_done: 'shell.overview.sectionUnread',
  quiet: 'status.idle',
  archived: 'shell.archived.groupTitle',
}
const OVERVIEW_DEFAULT_FILTER: OverviewFilterState = { bucket: 'all', profileId: '', nodeId: '', project: '', source: 'human', query: '', groupBy: 'status' }
const VALID_PARAM_SETS = {
  bucket: new Set(['needs_attention', 'unread_done', 'running', 'archived']),
  source: new Set(['automated', 'all']),
}
const isOverviewGrouping = (value: string): value is OverviewGroupBy =>
  value === 'profile' || value === 'node' || value === 'project' || isConversationGroupKey(value)
const DATE_BUCKET_ORDER: readonly SidebarDateBucket[] = ['today', 'yesterday', 'earlier']
const DATE_BUCKET_LABEL_KEYS: Record<SidebarDateBucket, WebMessageKey> = {
  today: 'shell.sidebar.dateToday',
  yesterday: 'shell.sidebar.dateYesterday',
  earlier: 'shell.sidebar.dateEarlier',
}

export const isOverviewDescendantActive = ({ conv, backgroundActive }: OverviewDescendant): boolean =>
  conv.status === 'working' || conv.status === 'blocked' || conv.status === 'error' || backgroundActive || conv.pendingAskCount > 0

export const overviewNodeKey = (conv: Pick<ConversationSummary, 'nodeId'>): string => conv.nodeId || 'local'

function sortOverviewDescendants(
  members: ReadonlyArray<ConversationSummary>,
  rootId: number,
  background: ConversationBackgroundIndex,
): OverviewDescendant[] {
  const byId = new Map(members.map((m) => [m.id, m] as const))
  const byParent = new Map<number, ConversationSummary[]>()
  for (const m of members) {
    if (m.parentConversationId === undefined) continue
    const list = byParent.get(m.parentConversationId)
    if (list) list.push(m)
    else byParent.set(m.parentConversationId, [m])
  }
  const makeEntry = (conv: ConversationSummary): OverviewDescendant => ({ conv, backgroundActive: background.get(conv.id)?.active === true })
  const directChildren = byParent.get(rootId) ?? []
  const directIds = new Set(directChildren.map((c) => c.id))
  const directEntries = directChildren.map((member) => {
    const subtree = new Set<number>()
    const queue = [member.id]
    let subtreeActiveCount = 0
    let subtreeErrorCount = 0
    let subtreeWaitingCount = 0
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i]!
      if (subtree.has(id)) continue
      subtree.add(id)
      const c = byId.get(id)
      if (c) {
        if (c.status === 'error') subtreeErrorCount += 1
        if (c.status === 'blocked' || c.pendingAskCount > 0) subtreeWaitingCount += 1
        if (c.status === 'working' || c.status === 'blocked' || background.get(c.id)?.active === true) subtreeActiveCount += 1
      }
      for (const child of byParent.get(id) ?? []) queue.push(child.id)
    }
    return {
      ...makeEntry(member),
      direct: true,
      subtreeActiveCount,
      subtreeErrorCount,
      subtreeWaitingCount,
      subtreeDescendantCount: Math.max(0, subtree.size - 1),
      subtreeConversationIds: [...subtree],
    }
  })
  const deeper = members.filter((m) => m.id !== rootId && !directIds.has(m.id)).map(makeEntry)
  return [...directEntries, ...deeper].sort(
    (a, b) => Number(isOverviewDescendantActive(b)) - Number(isOverviewDescendantActive(a)) || b.conv.createdAt - a.conv.createdAt || b.conv.id - a.conv.id,
  )
}

const compareOverviewCards = (a: OverviewCard, b: OverviewCard): number =>
  CARD_BUCKET_ORDER[a.bucket] - CARD_BUCKET_ORDER[b.bucket] ||
  Number(Boolean(b.root.pinned)) - Number(Boolean(a.root.pinned)) ||
  b.root.createdAt - a.root.createdAt || b.root.id - a.root.id

export function projectViewedOverviewCards(cards: OverviewCard[], viewed: ReadonlySet<number>): OverviewCard[] {
  if (!cards.some((card) => card.bucket === 'unread_done' && viewed.has(card.root.id))) return cards
  return cards.map((card): OverviewCard => card.bucket === 'unread_done' && viewed.has(card.root.id) ? { ...card, bucket: 'quiet' } : card).sort(compareOverviewCards)
}

export function buildOverviewCards(input: {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  viewedConversationIds?: ReadonlySet<number>
  t: WebMessageTranslator
}): OverviewCard[] {
  const profileNames = new Map(input.profiles.map((p) => [p.id, p.name] as const))
  const directRank = (d: OverviewDescendant) => ((d.subtreeErrorCount ?? 0) > 0 || (d.subtreeWaitingCount ?? 0) > 0 ? 1 : (d.subtreeActiveCount ?? 0) > 0 ? 0 : -1)
  const cards = collectAttentionTrees(input)
    .map((agg): OverviewCard => {
      const descendants = sortOverviewDescendants(agg.members, agg.root.id, input.background)
      const directDescendants = descendants
        .filter((d) => d.direct === true)
        .sort((a, b) => directRank(b) - directRank(a) || a.conv.createdAt - b.conv.createdAt || a.conv.id - b.conv.id)
      const byRecency = [...agg.members].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
      return {
        root: agg.root,
        bucket: agg.bucket ?? 'quiet',
        hasWaiting: agg.hasWaiting,
        hasError: agg.hasError,
        representative: agg.representative,
        backgroundActive: agg.backgroundActive,
        backgroundSummary: agg.backgroundSummary,
        activeDescendantCount: agg.activeDescendantCount,
        targetConversationId: agg.targetConversationId,
        profileLabel: profileNames.get(agg.root.profileId) ?? agg.root.profileId,
        summaryText: composeHonestTreeSummary({
          representative: agg.representative,
          root: agg.root,
          backgroundActive: agg.backgroundActive,
          backgroundSummary: agg.backgroundSummary,
          activeDescendantCount: agg.activeDescendantCount,
          t: input.t,
        }),
        automated: agg.root.ownedBy === 'helmx',
        memberIds: agg.members.map((m) => m.id),
        errorMembers: byRecency.filter((m) => m.status === 'error'),
        waitingMembers: byRecency.filter((m) => m.status === 'blocked' || m.pendingAskCount > 0),
        descendants,
        directDescendants,
        hiddenDescendantCount: Math.max(0, descendants.length - OVERVIEW_DESCENDANT_LIMIT),
      }
    })
    .sort(compareOverviewCards)
  return input.viewedConversationIds === undefined ? cards : projectViewedOverviewCards(cards, input.viewedConversationIds)
}

export function buildArchivedOverviewCards(input: {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
}): OverviewCard[] {
  const byId = new Map(input.conversations.map((c) => [c.id, c] as const))
  const enabled = collectEnabledPluginIds(input.plugins)
  const profileNames = new Map(input.profiles.map((p) => [p.id, p.name] as const))
  const trees = new Map<number, ConversationSummary[]>()
  for (const c of input.conversations) {
    const rootId = resolveNotificationRootId(byId, c.id)
    const list = trees.get(rootId)
    if (list) list.push(c)
    else trees.set(rootId, [c])
  }
  const cards: OverviewCard[] = []
  for (const [rootId, members] of trees) {
    const root = byId.get(rootId)
    if (!root || !isConversationArchived(root) || root.parentConversationId !== undefined || (root.ownedBy ?? 'human') !== 'human') continue
    const profile = input.profiles.find((p) => p.id === root.profileId)
    if (profile && !isProfileVisible(profile, enabled)) continue
    const descendants = sortOverviewDescendants(members, root.id, input.background)
    cards.push({
      root,
      bucket: 'archived',
      hasWaiting: false,
      hasError: false,
      representative: root,
      backgroundActive: false,
      backgroundSummary: '',
      activeDescendantCount: 0,
      targetConversationId: root.id,
      profileLabel: profileNames.get(root.profileId) ?? root.profileId,
      summaryText: '',
      automated: false,
      memberIds: members.map((m) => m.id),
      errorMembers: [],
      waitingMembers: [],
      descendants,
      directDescendants: descendants.filter((d) => d.direct === true),
      hiddenDescendantCount: Math.max(0, descendants.length - OVERVIEW_DESCENDANT_LIMIT),
    })
  }
  return cards.sort((a, b) => b.root.createdAt - a.root.createdAt || b.root.id - a.root.id)
}

export function overviewDescendantMatchesQuery(descendant: OverviewDescendant, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return false
  const idNeedle = needle.startsWith('#') ? needle.slice(1) : needle
  return /^\d+$/.test(idNeedle) ? descendant.conv.id === Number(idNeedle) : descendant.conv.title.toLowerCase().includes(needle)
}

function overviewCardMatchesQuery(card: OverviewCard, needle: string, directories?: readonly ConversationDirectory[]): boolean {
  if (!needle) return true
  if (directories?.some(d => conversationGroupMatchesQuery(d.byConversation.get(card.root.id), needle))) return true
  if (
    card.root.title.toLowerCase().includes(needle) ||
    card.profileLabel.toLowerCase().includes(needle) ||
    overviewNodeKey(card.root).toLowerCase().includes(needle) ||
    overviewProjectKey(card.root).toLowerCase().includes(needle) ||
    card.summaryText.toLowerCase().includes(needle) ||
    (card.root.status === 'working' && card.root.doing?.toLowerCase().includes(needle) === true)
  ) return true
  const idNeedle = needle.startsWith('#') ? needle.slice(1) : needle
  if (/^\d+$/.test(idNeedle)) {
    const wanted = Number(idNeedle)
    return card.root.id === wanted || card.descendants.some((d) => d.conv.id === wanted)
  }
  return card.descendants.some((d) => overviewDescendantMatchesQuery(d, needle))
}

export function filterOverviewCards(cards: ReadonlyArray<OverviewCard>, f: OverviewCardFilter): OverviewCard[] {
  const needle = f.query?.trim().toLowerCase() ?? ''
  return cards.filter(
    (c) =>
      (f.bucket === 'all' || c.bucket === f.bucket) &&
      (!f.profileId || c.root.profileId === f.profileId) &&
      (!f.nodeId || overviewNodeKey(c.root) === f.nodeId) &&
      (!f.project || overviewProjectKey(c.root) === f.project) &&
      (f.source !== 'human' || !c.automated) &&
      (f.source !== 'automated' || c.automated) &&
      overviewCardMatchesQuery(c, needle, f.directories),
  )
}

export function overviewBucketCounts(
  cards: ReadonlyArray<OverviewCard>,
  ctx: Partial<Omit<OverviewCardFilter, 'bucket'>> = {},
  archivedCards: ReadonlyArray<OverviewCard> = [],
): { all: number; needs_attention: number; running: number; unread_done: number; archived: number } {
  const { source, profileId = '', nodeId = '', ...filters } = ctx
  const base = { ...filters, bucket: 'all' as const, profileId, nodeId }
  const scoped = filterOverviewCards(cards, { ...base, source })
  const counts = { all: scoped.length, needs_attention: 0, running: 0, unread_done: 0, archived: archivedCards.length ? filterOverviewCards(archivedCards, base).length : 0 }
  for (const c of scoped) if (c.bucket === 'needs_attention' || c.bucket === 'running' || c.bucket === 'unread_done') counts[c.bucket] += 1
  return counts
}

export function overviewProfileOptions(cards: ReadonlyArray<OverviewCard>): Array<{ id: string; label: string }> {
  const seen = new Set<string>()
  const out: Array<{ id: string; label: string }> = []
  for (const c of cards) {
    if (!seen.has(c.root.profileId)) {
      seen.add(c.root.profileId)
      out.push({ id: c.root.profileId, label: c.profileLabel })
    }
  }
  return out
}

export const overviewNodeOptions = (cards: ReadonlyArray<OverviewCard>): string[] => [...new Set(cards.map((c) => overviewNodeKey(c.root)))]

export function overviewProjectOptions(cards: ReadonlyArray<OverviewCard>): Array<{ id: string; label: string }> {
  const keys = [...new Set(cards.map((c) => overviewProjectKey(c.root)).filter(Boolean))]
  return keys.map((key) => ({ id: key, label: overviewProjectLabel(key, keys) }))
}

export interface OverviewFilterAvailability {
  project: boolean
  profile: boolean
  node: boolean
  source: boolean
}

/**
 * 高级筛选入口只在该维度能真正改变结果时出现：全部已知卡片（含归档）至少有两个不同取值才算有效。
 * 仅一个项目但仍有未指定目录的会话时，项目筛选照常保留。
 */
export function overviewFilterAvailability(
  allKnownCards: ReadonlyArray<OverviewCard>,
  ctx: { automatedCount: number; sourceFilter: OverviewSourceFilter },
): OverviewFilterAvailability {
  return {
    project: new Set(allKnownCards.map((c) => overviewProjectKey(c.root))).size > 1,
    profile: new Set(allKnownCards.map((c) => c.root.profileId)).size > 1,
    node: new Set(allKnownCards.map((c) => overviewNodeKey(c.root))).size > 1,
    source: ctx.automatedCount > 0 || ctx.sourceFilter !== 'human',
  }
}

export type OverviewActiveFilterKind = 'project' | 'profile' | 'node' | 'source'

export interface OverviewActiveFilter {
  kind: OverviewActiveFilterKind | 'scope'
  param: OverviewFilterParamKey
  icon: 'folder' | 'bot' | 'server' | 'cpu' | 'layers'
  label: string
  clearLabel: string
}

const ACTIVE_FILTER_META: Record<OverviewActiveFilterKind, { param: OverviewFilterParamKey; icon: OverviewActiveFilter['icon']; nameKey: WebMessageKey }> = {
  project: { param: 'project', icon: 'folder', nameKey: 'shell.overview.filterNameProject' },
  profile: { param: 'profile', icon: 'bot', nameKey: 'shell.overview.filterNameProfile' },
  node: { param: 'node', icon: 'server', nameKey: 'shell.overview.filterNameNode' },
  source: { param: 'source', icon: 'cpu', nameKey: 'shell.overview.filterNameSource' },
}

/** 已生效的高级筛选条件（写入 sp.* / ssp.* 的那一份状态），供可见可清除的条件标签渲染。 */
export function buildOverviewActiveFilters(input: {
  project: string
  profileId: string
  nodeId: string
  source: OverviewSourceFilter
  archivedView: boolean
  scope?: ConversationScope
  profileOptions: ReadonlyArray<{ id: string; label: string }>
  t: WebMessageTranslator
}): OverviewActiveFilter[] {
  const { t } = input
  const out: OverviewActiveFilter[] = []
  const push = (kind: OverviewActiveFilterKind, valueLabel: string) => {
    const meta = ACTIVE_FILTER_META[kind]
    const name = t(meta.nameKey)
    out.push({ kind, param: meta.param, icon: meta.icon, label: `${name} ${valueLabel}`, clearLabel: t('shell.overview.clearFilterChip', { name, value: valueLabel }) })
  }
  if (input.scope) {
    const name = input.scope.directory.label
    const value = input.scope.group?.label ?? t('shell.scope.unlinked')
    out.push({ kind: 'scope', param: 'scope', icon: 'layers', label: `${name} ${value}`, clearLabel: t('shell.overview.clearFilterChip', { name, value }) })
  }
  if (input.project !== '') push('project', overviewProjectLabel(input.project) || input.project)
  if (input.profileId !== '') push('profile', input.profileOptions.find((o) => o.id === input.profileId)?.label ?? input.profileId)
  if (input.nodeId !== '') push('node', input.nodeId === 'local' ? t('common.localMachine') : input.nodeId)
  if (!input.archivedView && input.source !== 'human') push('source', t(input.source === 'automated' ? 'shell.overview.sourceAutomated' : 'shell.overview.sourceFilter'))
  return out
}

export function groupOverviewCards(cards: ReadonlyArray<OverviewCard>, groupBy: OverviewGroupBy, t: WebMessageTranslator, directory?: ConversationDirectory): OverviewCardGroup[] {
  if (cards.length === 0) return []
  if (isConversationGroupKey(groupBy) && directory?.key !== groupBy) groupBy = 'status'
  const byKey = new Map<string, OverviewCardGroup>()
  const allProjects = groupBy === 'project' ? [...new Set(cards.map((c) => overviewProjectKey(c.root)).filter(Boolean))] : undefined
  for (const card of cards) {
    let id: string
    let init: () => OverviewCardGroup
    if (groupBy === 'status') {
      id = card.bucket
      init = () => ({ key: `bucket:${card.bucket}`, kind: 'bucket', bucket: card.bucket, label: t(BUCKET_LABEL_KEYS[card.bucket]), cards: [] })
    } else if (groupBy === 'profile') {
      id = card.root.profileId
      init = () => ({ key: `profile:${id}`, kind: 'profile', label: card.profileLabel || id, cards: [] })
    } else if (groupBy === 'project') {
      id = overviewProjectKey(card.root)
      init = () => ({ key: `project:${id || 'none'}`, kind: 'project', projectKey: id, label: id ? overviewProjectLabel(id, allProjects) : t('shell.overview.noProject'), cards: [] })
    } else if (groupBy === directory?.key) {
      const group = directory.byConversation.get(card.root.id)
      id = group?.id ?? ''
      init = () => ({ key: conversationScopeKey(directory, id), kind: 'linked', label: group?.label ?? t('shell.scope.unlinked'), cards: [] })
    } else {
      id = overviewNodeKey(card.root)
      init = () => ({ key: `node:${id}`, kind: 'node', nodeId: id, label: id === 'local' ? t('common.localMachine') : id, cards: [] })
    }
    let g = byKey.get(id)
    if (!g) {
      g = init()
      byKey.set(id, g)
    }
    g.cards.push(card)
  }
  return groupBy === 'status' ? ORDERED_BUCKETS.map((b) => byKey.get(b)).filter((g): g is OverviewCardGroup => g !== undefined) : [...byKey.values()]
}

export const overviewShouldShowSectionHeaders = (
  f: Pick<OverviewFilterState, 'groupBy' | 'bucket' | 'profileId' | 'nodeId'> & { project?: string },
): boolean =>
  !(
    (f.groupBy === 'status' && f.bucket !== 'all') ||
    (f.groupBy === 'profile' && f.profileId !== '') ||
    (f.groupBy === 'node' && f.nodeId !== '') ||
    (f.groupBy === 'project' && (f.project ?? '') !== '')
  )

export function parseOverviewFilterParams(params: Record<string, string> | undefined): OverviewFilterState {
  if (!params) return OVERVIEW_DEFAULT_FILTER
  return {
    bucket: VALID_PARAM_SETS.bucket.has(params.bucket ?? '') ? (params.bucket as OverviewBucketFilter) : 'all',
    profileId: params.profile ?? '',
    nodeId: params.node ?? '',
    project: params.project ?? '',
    source: VALID_PARAM_SETS.source.has(params.source ?? '') ? (params.source as OverviewSourceFilter) : 'human',
    query: params.q ?? '',
    groupBy: params.group && isOverviewGrouping(params.group) ? params.group : 'status',
  }
}

export function overviewFilterParamsRepair(params: Record<string, string> | undefined): Record<string, undefined> | null {
  if (!params) return null
  const deletions: Record<string, undefined> = {}
  let needed = false
  for (const key of Object.keys(params)) {
    const known = (OVERVIEW_FILTER_PARAM_KEYS as readonly string[]).includes(key)
    const value = params[key] ?? ''
    const invalid = key === 'group' ? !isOverviewGrouping(value)
      : (key === 'bucket' || key === 'source') && !VALID_PARAM_SETS[key].has(value)
    if (!known || invalid) {
      deletions[key] = undefined
      needed = true
    }
  }
  return needed ? deletions : null
}

export function loadSidebarGroupBy(storage?: StorageReader | null): SidebarGroupBy {
  const raw = readStorageItem(SIDEBAR_GROUP_BY_STORAGE_KEY, storage)
  return raw && (raw === 'date' || isOverviewGrouping(raw)) ? raw : 'status'
}

export function saveSidebarGroupBy(groupBy: SidebarGroupBy, storage?: StorageWriter | null): SidebarGroupBy {
  writeStorageItem(SIDEBAR_GROUP_BY_STORAGE_KEY, groupBy, storage)
  return groupBy
}

function sliceQuietGroup(cards: ReadonlyArray<OverviewCard>, activeIds: ReadonlySet<number>, quietLimit: number) {
  const pinnedActive: OverviewCard[] = []
  const pinnedQuiet: OverviewCard[] = []
  const active: OverviewCard[] = []
  const quiet: OverviewCard[] = []
  for (const c of cards) {
    if (c.root.pinned) (c.bucket === 'quiet' ? pinnedQuiet : pinnedActive).push(c)
    else (c.bucket === 'quiet' ? quiet : active).push(c)
  }
  const byRecency = (a: OverviewCard, b: OverviewCard) => b.root.updatedAt - a.root.updatedAt || b.root.createdAt - a.root.createdAt || b.root.id - a.root.id
  pinnedQuiet.sort(byRecency)
  quiet.sort(byRecency)
  const cap = Math.max(0, quietLimit)
  const kept = quiet.filter((c, i) => i < cap || activeIds.has(c.root.id) || c.descendants.some((d) => activeIds.has(d.conv.id)))
  return { cards: [...pinnedActive, ...pinnedQuiet, ...active, ...kept], omittedQuietCount: quiet.length - kept.length }
}

const sortSidebarCards = (cards: ReadonlyArray<OverviewCard>): OverviewCard[] =>
  [...cards].sort((a, b) => CARD_BUCKET_ORDER[a.bucket] - CARD_BUCKET_ORDER[b.bucket] || b.root.updatedAt - a.root.updatedAt || b.root.createdAt - a.root.createdAt || b.root.id - a.root.id)

export function buildSidebarGroupedWorkingSet(input: {
  groupBy: SidebarGroupBy
  mainConversationId?: number
  tracking?: ReadonlyMap<number, ConversationTracking>
  directories?: readonly ConversationDirectory[]
  cards: ReadonlyArray<OverviewCard>
  activeConversationIds: ReadonlySet<number>
  agentStandings?: ReadonlyArray<AgentStanding>
  query?: string
  recentLimit?: number
  perGroupQuietLimit?: number
  nowMs?: number
  t: WebMessageTranslator
}): SidebarGroupedWorkingSet {
  const {
    directories, cards, activeConversationIds, agentStandings, query = '',
    recentLimit = SIDEBAR_RECENT_QUIET_LIMIT, perGroupQuietLimit = SIDEBAR_PER_GROUP_QUIET_LIMIT, nowMs, t,
  } = input
  const directory = directories?.find(d => d.key === input.groupBy)
  const groupBy = isConversationGroupKey(input.groupBy) && !directory ? 'status' : input.groupBy
  const roots = cards.filter((c) => !c.automated)
  const totalRootCount = roots.length
  const needle = query.trim().toLowerCase()
  const searchActive = needle !== ''

  // Promote a complete matching tree before pinning and quiet limits, keeping one order for navigation and selection.
  const matches = searchActive ? roots.filter(card => overviewCardMatchesQuery(card, needle, directories)) : roots
  const main = input.mainConversationId === undefined ? undefined : matches.find(c => c.root.id === input.mainConversationId)
  const scoped = main ? matches.filter(c => c !== main) : matches
  const result = (groups: SidebarWorkingSetGroup[], omittedQuietCount: number): SidebarGroupedWorkingSet => {
    if (main) groups.unshift({ key: 'main', kind: 'main', label: main.root.title, cards: [main], totalGroupCount: 1 })
    return { groups, totalRootCount, omittedQuietCount, searchActive }
  }

  if (groupBy === 'status' || groupBy === 'project' || groupBy === 'date') {
    const pinned = sortSidebarCards(scoped.filter((c) => c.root.pinned))
    const unpinned = scoped.filter((c) => !c.root.pinned)
    const groups: SidebarWorkingSetGroup[] = pinned.length
      ? [{ key: 'pinned', kind: 'pinned', label: t('shell.sidebar.pinnedGroup'), cards: pinned, totalGroupCount: pinned.length }]
      : []
    let omittedQuietCount = 0
    const pushBucket = (meta: Omit<SidebarWorkingSetGroup, 'cards' | 'totalGroupCount'>, raw: OverviewCard[], limit: number) => {
      if (searchActive) {
        groups.push({ ...meta, cards: sortSidebarCards(raw), totalGroupCount: raw.length })
      } else {
        const sliced = sliceQuietGroup(raw, activeConversationIds, limit)
        omittedQuietCount += sliced.omittedQuietCount
        if (sliced.cards.length) groups.push({ ...meta, cards: sliced.cards, totalGroupCount: raw.length })
      }
    }

    if (groupBy === 'status') {
      for (const group of groupOverviewCards(unpinned, 'status', t)) {
        if (group.bucket !== 'quiet') {
          groups.push({ ...group, totalGroupCount: group.cards.length })
          continue
        }
        const following: OverviewCard[] = []
        const recent: OverviewCard[] = []
        const resolved: OverviewCard[] = []
        for (const card of group.cards) {
          const state = input.tracking?.get(card.root.id)
          if (state === 'open') following.push(card)
          else if (state === 'resolved') resolved.push(card)
          else recent.push(card)
        }
        if (following.length) pushBucket({ key: 'bucket:following', kind: 'bucket', label: t('shell.sidebar.following') }, following, Infinity)
        if (recent.length) pushBucket({ key: group.key, kind: 'bucket', bucket: 'quiet', label: t('shell.sidebar.recent') }, recent, recentLimit)
        if (resolved.length) pushBucket({ key: 'bucket:resolved', kind: 'bucket', label: t('shell.sidebar.resolved') }, resolved, Infinity)
      }
    } else if (groupBy === 'date') {
      const byBucket = new Map<SidebarDateBucket, OverviewCard[]>()
      for (const c of unpinned) {
        const b = resolveDateBucket(Math.max(c.root.updatedAt, c.representative.updatedAt), nowMs)
        const list = byBucket.get(b)
        if (list) list.push(c)
        else byBucket.set(b, [c])
      }
      for (const b of DATE_BUCKET_ORDER) {
        const raw = byBucket.get(b)
        if (raw?.length) pushBucket({ key: `date:${b}`, kind: 'date', dateBucket: b, label: t(DATE_BUCKET_LABEL_KEYS[b]) }, raw, b === 'today' ? recentLimit : perGroupQuietLimit)
      }
    } else {
      const byProject = new Map<string, OverviewCard[]>()
      for (const c of unpinned) {
        const pk = overviewProjectKey(c.root)
        const list = byProject.get(pk)
        if (list) list.push(c)
        else byProject.set(pk, [c])
      }
      const allKeys = [...byProject.keys()].filter(Boolean)
      const entries = [...byProject.entries()].sort(([a, ca], [b, cb]) => {
        if ((a === '') !== (b === '')) return a === '' ? 1 : -1
        const actA = ca.some((c) => c.bucket !== 'quiet')
        const actB = cb.some((c) => c.bucket !== 'quiet')
        if (actA !== actB) return actA ? -1 : 1
        return Math.max(...cb.map((c) => c.root.updatedAt)) - Math.max(...ca.map((c) => c.root.updatedAt)) || a.localeCompare(b)
      })
      for (const [pk, raw] of entries) {
        pushBucket({ key: pk ? `project:${pk}` : 'project:none', kind: 'project', projectKey: pk, label: pk ? overviewProjectLabel(pk, allKeys) : t('shell.overview.noProject') }, raw, perGroupQuietLimit)
      }
    }
    return result(groups, omittedQuietCount)
  }

  const standingByProfile = new Map((agentStandings ?? []).map((s) => [s.profileId, s] as const))
  if (searchActive) {
    const groups = groupOverviewCards(scoped, groupBy, t, directory).map((g) => {
      const sorted = sortSidebarCards(g.cards)
      if (groupBy !== 'profile') return { ...g, cards: sorted, totalGroupCount: g.cards.length }
      const profileId = g.cards[0]!.root.profileId
      const s = standingByProfile.get(profileId)
      return { ...g, cards: sorted, profileId, label: s?.label || g.label, canCreateConversation: s?.canCreateConversation === true, totalGroupCount: g.cards.length }
    })
    return result(groups, 0)
  }

  let omittedQuietCount = 0
  if (groupBy === 'node' || isConversationGroupKey(groupBy)) {
    const groups = groupOverviewCards(scoped, groupBy, t, directory).map((g) => {
      const sliced = sliceQuietGroup(g.cards, activeConversationIds, perGroupQuietLimit)
      omittedQuietCount += sliced.omittedQuietCount
      return { ...g, cards: sliced.cards, totalGroupCount: g.cards.length }
    })
    return result(groups, omittedQuietCount)
  }

  const byProfile = new Map<string, OverviewCard[]>()
  for (const c of scoped) {
    const list = byProfile.get(c.root.profileId)
    if (list) list.push(c)
    else byProfile.set(c.root.profileId, [c])
  }
  const seen = new Set<string>()
  const groups: SidebarWorkingSetGroup[] = []
  const appendProfile = (profileId: string, label: string, canCreateConversation: boolean, raw: OverviewCard[]) => {
    const sliced = sliceQuietGroup(raw, activeConversationIds, perGroupQuietLimit)
    omittedQuietCount += sliced.omittedQuietCount
    groups.push({ key: `profile:${profileId}`, kind: 'profile', profileId, label, canCreateConversation, cards: sliced.cards, totalGroupCount: raw.length })
    seen.add(profileId)
  }
  for (const s of agentStandings ?? []) {
    const raw = byProfile.get(s.profileId) ?? []
    if (raw.length > 0 || s.canCreateConversation) appendProfile(s.profileId, s.label, s.canCreateConversation, raw)
  }
  for (const [pid, raw] of byProfile) if (!seen.has(pid)) appendProfile(pid, raw[0]!.profileLabel || pid, false, raw)
  return result([...groups.filter((g) => g.cards.length > 0), ...groups.filter((g) => g.cards.length === 0)], omittedQuietCount)
}

export function resolveSidebarOverviewDescendants(input: {
  card: OverviewCard
  expanded: boolean
  activeConversationIds: ReadonlySet<number>
  query?: string
}): SidebarOverviewDescendantsSlice {
  const { card, expanded, activeConversationIds, query = '' } = input
  const descendants = card.directDescendants
  if (descendants.length === 0) return { visible: [], hiddenCount: 0, hasCollapsibleQuiet: false }

  const branchByConv = new Map<number, number>()
  for (const d of descendants) for (const id of d.subtreeConversationIds ?? [d.conv.id]) branchByConv.set(id, d.conv.id)
  const currentBranches = new Set<number>()
  for (const id of activeConversationIds) { const b = branchByConv.get(id); if (b !== undefined) currentBranches.add(b) }
  const matchedBranches = new Set<number>()
  const trimmed = query.trim()
  if (trimmed) {
    for (const c of card.descendants) {
      if (overviewDescendantMatchesQuery(c, trimmed)) { const b = branchByConv.get(c.conv.id); if (b !== undefined) matchedBranches.add(b) }
    }
  }
  const isAttn = (d: OverviewDescendant) => (d.subtreeErrorCount ?? 0) > 0 || (d.subtreeWaitingCount ?? 0) > 0
  const ranked = [...descendants].sort(
    (a, b) =>
      Number(currentBranches.has(b.conv.id)) - Number(currentBranches.has(a.conv.id)) ||
      Number(matchedBranches.has(b.conv.id)) - Number(matchedBranches.has(a.conv.id)) ||
      Number(isAttn(b)) - Number(isAttn(a)) ||
      a.conv.createdAt - b.conv.createdAt ||
      a.conv.id - b.conv.id,
  )
  const selected = expanded ? ranked : ranked.filter((d) => currentBranches.has(d.conv.id) || matchedBranches.has(d.conv.id) || isAttn(d)).slice(0, SIDEBAR_DESCENDANT_AUTO_LIMIT)
  const selectedIds = new Set(selected.map((d) => d.conv.id))
  const visible = descendants.filter((d) => selectedIds.has(d.conv.id))
  return { visible, hiddenCount: Math.max(0, ranked.length - visible.length), hasCollapsibleQuiet: ranked.length > 0 }
}

export const resolveSidebarOverviewPrimaryTarget = (card: OverviewCard, visibleDescendants: ReadonlyArray<OverviewDescendant>): number =>
  card.targetConversationId !== card.root.id && visibleDescendants.some((d) => d.conv.id === card.targetConversationId) ? card.root.id : card.targetConversationId
