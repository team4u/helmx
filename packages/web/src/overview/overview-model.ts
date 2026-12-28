import type { ConversationSummary, ConversationTracking } from '@helmx/protocol/browser'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { collectAttentionTrees, composeHonestTreeSummary, projectAttentionTree, type CardScope, resolveViewedAttentionBucket, type AttentionBucket, type AttentionTreeAggregate } from '../shell/attention-model.js'
import { conversationSubtreeIds, isVisibleRun, type ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { compareSummaries, conversationIndex } from '../lib/conversation-index.js'
import { groupVisibleTrees, type AttentionTreeInput } from '../shell/attention-tree-index.js'
import { conversationGroupMatchesQuery, conversationScopeKey, isConversationGroupKey, type ConversationDirectory, type ConversationGroupKey, type ConversationScope } from './conversation-groups.js'
import { overviewProjectKey, overviewProjectLabel } from './project-path-model.js'

export { overviewProjectKey, overviewProjectLabel } from './project-path-model.js'
export * from './overview-timing.js'
export * from './conversation-item-model.js'
export * from './overview-actions-model.js'

export type OverviewCardBucket = AttentionBucket | 'quiet' | 'archived'
export type OverviewBucketFilter = 'all' | AttentionBucket | 'archived'
export type OverviewSourceFilter = 'human' | 'automated' | 'all'
export type OverviewGroupBy = ConversationGroupKey | 'status' | 'profile' | 'node' | 'project' | 'date'

export function conversationGroupOptions(directories: readonly ConversationDirectory[], t: WebMessageTranslator) {
  const options: Array<{ value: OverviewGroupBy; label: string; icon: string }> = [
    { value: 'status', label: t('shell.overview.groupByStatus'), icon: 'activity' },
    ...directories.map((d) => ({ value: d.key, label: t('shell.scope.by', { name: d.label }), icon: d.icon })),
    { value: 'project', label: t('shell.overview.groupByProject'), icon: 'folder' },
    { value: 'date', label: t('shell.overview.groupByDate'), icon: 'clock' },
    { value: 'profile', label: t('shell.overview.groupByProfile'), icon: 'bot' },
    { value: 'node', label: t('shell.overview.groupByNode'), icon: 'server' },
  ]
  return options
}

export interface OverviewCardGroup {
  key: string
  kind: 'source' | 'bucket' | 'profile' | 'node' | 'project' | 'linked' | 'date'
  bucket?: OverviewCardBucket
  trackingGroup?: ConversationTracking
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
  activeSource?: ConversationSummary
  hasWaiting: boolean
  hasError: boolean
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
  activeDescendantCount: number
  targetConversationId: number
  trackedAttention?: true
  trackedFailure?: true
  directOpen?: true
  /** The root still owns the scope, grouping and bucket. Only this child is shown. */
  childMatch?: OverviewDescendant
  profileLabel: string
  summaryText: string
  automated: boolean
  tree: OverviewCardTree
  errorMembers: readonly ConversationSummary[]
  waitingMembers: readonly ConversationSummary[]
  searchMatch?: true
}

interface OverviewCardTree {
  members: readonly ConversationSummary[]
  descendantCount: number
  backgroundIds?: ReadonlySet<number>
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

export interface SidebarWorkingSetGroup {
  key: string
  kind: 'bucket' | 'pinned'
  bucket?: OverviewCardBucket
  label: string
  cards: OverviewCard[]
}

export interface SidebarGroupedWorkingSet {
  groups: SidebarWorkingSetGroup[]
  totalRootCount: number
  singleMatchId?: number
  searchActive: boolean
}

export interface SidebarOverviewDescendantsSlice {
  visible: OverviewDescendant[]
  hiddenCount: number
  hasCollapsibleQuiet: boolean
}

export const OVERVIEW_DESCENDANT_LIMIT = 5
export const SIDEBAR_DESCENDANT_AUTO_LIMIT = 3
export const OVERVIEW_FILTER_PARAM_KEYS = ['bucket', 'profile', 'node', 'project', 'source', 'q', 'group', 'scope', 'fixed'] as const
export type OverviewFilterParamKey = (typeof OVERVIEW_FILTER_PARAM_KEYS)[number]

const STATUS_GROUPS = ['needs_attention', 'unread_done', 'running', 'following', 'quiet', 'resolved', 'archived'] as const
type StatusGroup = (typeof STATUS_GROUPS)[number]
const CARD_BUCKET_ORDER: Record<OverviewCardBucket, number> = { needs_attention: 0, unread_done: 1, running: 2, quiet: 3, archived: 4 }
const BUCKET_LABEL_KEYS: Record<StatusGroup, WebMessageKey> = {
  following: 'shell.sidebar.following',
  resolved: 'shell.sidebar.resolved',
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
  value === 'date' || value === 'profile' || value === 'node' || value === 'project' || isConversationGroupKey(value)
type DateBucket = 'today' | 'yesterday' | 'earlier'
const DATE_BUCKET_ORDER: readonly DateBucket[] = ['today', 'yesterday', 'earlier']
const DATE_BUCKET_LABEL_KEYS: Record<DateBucket, WebMessageKey> = {
  today: 'shell.overview.dateToday',
  yesterday: 'shell.overview.dateYesterday',
  earlier: 'shell.overview.dateEarlier',
}

export function resolveDateBucket(timestampMs: number, nowMs = Date.now()): DateBucket {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'earlier'
  const now = new Date(nowMs)
  if (timestampMs >= new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) return 'today'
  if (timestampMs >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()) return 'yesterday'
  return 'earlier'
}

export const isRunningOverviewDescendant = ({ conv, backgroundActive }: OverviewDescendant): boolean =>
  isVisibleRun(conv) || backgroundActive

export const isOverviewDescendantActive = (descendant: OverviewDescendant): boolean => {
  const { conv } = descendant
  return isRunningOverviewDescendant(descendant) || conv.status === 'blocked' || conv.status === 'error' || conv.pendingAskCount > 0
}

export const overviewNodeKey = (conv: Pick<ConversationSummary, 'nodeId'>): string => conv.nodeId || 'local'

function sortOverviewDescendants(
  members: ReadonlyArray<ConversationSummary>,
  rootId: number,
  backgroundIds?: ReadonlySet<number>,
): OverviewDescendant[] {
  const byParent = new Map<number, ConversationSummary[]>()
  for (const m of members) {
    if (m.parentConversationId === undefined) continue
    const list = byParent.get(m.parentConversationId)
    if (list) list.push(m)
    else byParent.set(m.parentConversationId, [m])
  }
  const makeEntry = (conv: ConversationSummary): OverviewDescendant => ({ conv, backgroundActive: backgroundIds?.has(conv.id) === true })
  const directChildren = byParent.get(rootId) ?? []
  const directEntries = directChildren.map((member) => {
    const subtree = new Set<number>()
    const queue = [member]
    let subtreeActiveCount = 0
    let subtreeErrorCount = 0
    let subtreeWaitingCount = 0
    for (let i = 0; i < queue.length; i++) {
      const c = queue[i]!
      const id = c.id
      if (subtree.has(id)) continue
      subtree.add(id)
      if (c.status === 'error') subtreeErrorCount += 1
      if (c.status === 'blocked' || c.pendingAskCount > 0) subtreeWaitingCount += 1
      if (isVisibleRun(c) || c.status === 'blocked' || backgroundIds?.has(c.id)) subtreeActiveCount += 1
      for (const child of byParent.get(id) ?? []) queue.push(child)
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
  const deeper = members.filter((m) => m.id !== rootId && m.parentConversationId !== rootId).map(makeEntry)
  return [...directEntries, ...deeper].sort(compareDescendants)
}

function compareDescendants(a: OverviewDescendant, b: OverviewDescendant) {
  return Number(isOverviewDescendantActive(b)) - Number(isOverviewDescendantActive(a)) || b.conv.createdAt - a.conv.createdAt || b.conv.id - a.conv.id
}

const EMPTY_DESCENDANTS: readonly OverviewDescendant[] = []
const EMPTY_MEMBERS: readonly ConversationSummary[] = []
const descendantRows = new WeakMap<OverviewCardTree, { all: readonly OverviewDescendant[]; direct: readonly OverviewDescendant[] }>()
const noDescendants = { all: EMPTY_DESCENDANTS, direct: EMPTY_DESCENDANTS }

export function overviewDescendantRows(card: OverviewCard) {
  const { tree, root } = card
  if (card.searchMatch || !tree.descendantCount) return noDescendants
  const cached = descendantRows.get(tree)
  if (cached) return cached
  const all = sortOverviewDescendants(tree.members, root.id, tree.backgroundIds)
  const direct = all.filter(row => row.direct)
    .sort((a, b) => directRank(b) - directRank(a) || a.conv.createdAt - b.conv.createdAt || a.conv.id - b.conv.id)
  const rows = { all, direct }
  descendantRows.set(tree, rows)
  return rows
}

function overviewCardTree(rootId: number, members: readonly ConversationSummary[], background: ConversationBackgroundIndex): OverviewCardTree {
  // A cached card only retains background signals for its own execution tree.
  let backgroundIds: Set<number> | undefined
  if (background.size) for (const { id } of members) {
    if (background.get(id)?.active) (backgroundIds ??= new Set()).add(id)
  }
  // A depth-limited group can contain descendants without the ancestor row.
  const descendantCount = members.length - Number(members.some(member => member.id === rootId))
  return { members, descendantCount, backgroundIds }
}

export const compareOverviewCards = (a: OverviewCard, b: OverviewCard): number =>
  CARD_BUCKET_ORDER[a.bucket] - CARD_BUCKET_ORDER[b.bucket] ||
  Number(Boolean(b.root.pinned)) - Number(Boolean(a.root.pinned)) ||
  b.root.createdAt - a.root.createdAt || b.root.id - a.root.id

const orderedCards = new WeakMap<readonly AttentionTreeAggregate[], CardScope & {
  profiles: AttentionTreeInput['profiles']
  t: WebMessageTranslator
  cards: OverviewCard[]
}>()
const viewedCards = new WeakMap<OverviewCard, OverviewCard>()
const cardsByTree = new WeakMap<AttentionTreeAggregate, { t: WebMessageTranslator; card: OverviewCard }>()

export function projectViewedOverviewCards(cards: OverviewCard[], viewed: ReadonlySet<number>): OverviewCard[] {
  if (!viewed.size || !cards.some((card) => card.bucket === 'unread_done' && viewed.has(card.root.id))) return cards
  return cards.map((card): OverviewCard => {
    if (card.bucket !== 'unread_done' || !viewed.has(card.root.id)) return card
    let quiet = viewedCards.get(card)
    if (!quiet) viewedCards.set(card, quiet = { ...card, bucket: 'quiet' })
    return quiet
  }).sort(compareOverviewCards)
}

export const byRecency = (a: ConversationSummary, b: ConversationSummary) => b.updatedAt - a.updatedAt || b.id - a.id
const directRank = (d: OverviewDescendant) => ((d.subtreeErrorCount ?? 0) > 0 || (d.subtreeWaitingCount ?? 0) > 0 ? 1 : (d.subtreeActiveCount ?? 0) > 0 ? 0 : -1)

export function conversationCardState(tree: AttentionTreeAggregate, viewed?: ReadonlySet<number>) {
  const { root, hasError, hasWaiting, trackedAttention, trackedFailure, activeSource, backgroundActive, backgroundSummary, targetConversationId } = tree
  const bucket: OverviewCardBucket = (viewed ? resolveViewedAttentionBucket(tree, viewed) : tree.bucket) ?? 'quiet'
  return { root, bucket, hasError, hasWaiting, trackedAttention, trackedFailure, activeSource, backgroundActive, backgroundSummary, targetConversationId }
}

export function cardFromTree(agg: AttentionTreeAggregate, background: ConversationBackgroundIndex, profileLabel: string, t: WebMessageTranslator) {
  const cached = cardsByTree.get(agg)
  let card = cached?.card
  if (!card || cached?.t !== t || card.profileLabel !== profileLabel) {
    const { members, hasMachineActive: _, ...summary } = agg
    card = {
      ...summary,
      tree: overviewCardTree(agg.root.id, members, background),
      ...conversationCardState(agg),
      profileLabel,
      summaryText: composeHonestTreeSummary({ ...summary, t }),
      automated: agg.root.ownedBy === 'helmx',
      errorMembers: agg.hasError ? members.filter(m => m.status === 'error').sort(byRecency) : EMPTY_MEMBERS,
      waitingMembers: agg.hasWaiting ? members.filter(m => m.status === 'blocked' || m.pendingAskCount > 0).sort(byRecency) : EMPTY_MEMBERS,
    }
    cardsByTree.set(agg, { t, card })
  }
  return card
}

export function buildOverviewCards(input: AttentionTreeInput & CardScope & {
  viewedConversationIds?: ReadonlySet<number>
  t: WebMessageTranslator
}): OverviewCard[] {
  const trees = collectAttentionTrees(input)
  const previous = orderedCards.get(trees)
  if (previous?.profiles === input.profiles && previous.t === input.t && previous.attention === input.attention
    && previous.asks === input.asks && previous.failures === input.failures) {
    return input.viewedConversationIds ? projectViewedOverviewCards(previous.cards, input.viewedConversationIds) : previous.cards
  }
  const profileNames = new Map(input.profiles.map((p) => [p.id, p.name] as const))
  // Trees already arrive in creation order. Stable partitions avoid a full sort.
  const partitions: OverviewCard[][] = Array.from({ length: Object.keys(CARD_BUCKET_ORDER).length * 2 }, () => [])
  for (const agg of trees) {
    const profileLabel = profileNames.get(agg.root.profileId) ?? agg.root.profileId
    let card = cardFromTree(agg, input.background, profileLabel, input.t)
    const projected = projectAttentionTree(agg, input)
    if (projected !== agg) card = { ...card, ...conversationCardState(projected) }
    partitions[CARD_BUCKET_ORDER[card.bucket] * 2 + (card.root.pinned ? 0 : 1)]!.push(card)
  }
  const cards = partitions.flat()
  if (!input.includeRoot) orderedCards.set(trees, { profiles: input.profiles, attention: input.attention, failures: input.failures, asks: input.asks, t: input.t, cards })
  return input.viewedConversationIds === undefined ? cards : projectViewedOverviewCards(cards, input.viewedConversationIds)
}

export function buildArchivedOverviewCards(input: AttentionTreeInput, rootIds?: ReadonlySet<number>): OverviewCard[] {
  let candidates = input.conversations
  if (rootIds) {
    const byId = conversationIndex(input.conversations)
    const members: ConversationSummary[] = []
    for (const id of conversationSubtreeIds(input.conversations, rootIds, true)) {
      const member = byId.get(id)
      if (member) members.push(member)
    }
    candidates = members.sort(compareSummaries)
  }
  const profileNames = new Map(input.profiles.map((p) => [p.id, p.name] as const))
  const cards: OverviewCard[] = []
  for (const [root, members] of groupVisibleTrees(input, true, candidates)) {
    if (!members || (rootIds && !rootIds.has(root.id))) continue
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
      tree: overviewCardTree(root.id, members, input.background),
      errorMembers: EMPTY_MEMBERS,
      waitingMembers: EMPTY_MEMBERS,
    })
  }
  return cards.sort((a, b) => b.root.createdAt - a.root.createdAt || b.root.id - a.root.id)
}

type SearchRoot = Pick<OverviewCard, 'root' | 'profileLabel'> & Partial<Pick<OverviewCard, 'summaryText' | 'representative'>>

// A browsing row may open a pending child. Its key must stay on the root until a search singles out the child.
export const overviewRowId = (card: Pick<OverviewCard, 'root' | 'childMatch'>) => card.childMatch?.conv.id ?? card.root.id

export function overviewSearch(filters: Partial<OverviewCardFilter>) {
  const needle = filters.query?.trim().toLowerCase() ?? ''
  const id = /^#?\d+$/.test(needle) ? Number(needle.replace(/^#/, '')) : undefined
  const exact = id !== undefined && needle.startsWith('#')
  const includes = (text?: string) => text?.toLowerCase().includes(needle) === true
  const inScope = (root: ConversationSummary) =>
    (!filters.profileId || root.profileId === filters.profileId) &&
    (!filters.nodeId || overviewNodeKey(root) === filters.nodeId) &&
    (!filters.project || overviewProjectKey(root) === filters.project)
  const matches = (conv: ConversationSummary) => conv.id === id || !exact && (
    includes(conv.title) || (isVisibleRun(conv) && includes(conv.doing)) || (conv.status === 'error' && includes(conv.lastError))
  )
  // A tree summary can quote a child's error. Only its source is a match for that text.
  const matchesRoot = ({ root, profileLabel, representative, summaryText }: SearchRoot) => matches(root) || (!exact && (
    filters.directories?.some(d => conversationGroupMatchesQuery(d.byConversation.get(root.id), needle)) ||
    includes(profileLabel) || includes(overviewNodeKey(root)) || includes(overviewProjectKey(root)) ||
    (!(representative?.status === 'error' && representative.lastError?.trim()) && includes(summaryText))
  ))

  function appendMatches(out: OverviewCard[], card: OverviewCard) {
    if (!inScope(card.root)) return
    if (!needle) {
      const openRoot = filters.profileId && (card.hasWaiting || card.hasError)
      out.push(openRoot ? { ...card, targetConversationId: card.root.id, directOpen: true } : card)
      return
    }
    if (matchesRoot(card)) {
      const { root } = card
      const errorMembers = card.errorMembers.filter(member => member.id === root.id)
      const waitingMembers = card.waitingMembers.filter(member => member.id === root.id)
      out.push({ ...card, targetConversationId: root.id, directOpen: true, searchMatch: true, representative: root,
        errorMembers, waitingMembers, hasError: !!errorMembers.length, hasWaiting: !!waitingMembers.length })
    }
    let children: OverviewDescendant[] | undefined
    for (const conv of card.tree.members) {
      if (conv.id === card.root.id || !matches(conv)) continue
      (children ??= []).push({ conv, backgroundActive: card.tree.backgroundIds?.has(conv.id) === true })
    }
    if (!children) return
    for (const childMatch of children.sort(compareDescendants)) {
      out.push({ ...card, childMatch, targetConversationId: childMatch.conv.id, directOpen: true, searchMatch: true })
    }
  }
  return { needle, inScope, matches, matchesRoot, appendMatches }
}

export function filterOverviewCards(cards: readonly OverviewCard[], f: OverviewCardFilter) {
  const search = overviewSearch(f)
  const matches: OverviewCard[] = []
  for (const card of cards) {
    if ((f.bucket !== 'all' && card.bucket !== f.bucket) ||
      (f.source === 'human' && card.automated) || (f.source === 'automated' && !card.automated)) continue
    search.appendMatches(matches, card)
  }
  return matches
}

export function overviewBucketCounts(
  cards: ReadonlyArray<OverviewCard>,
  ctx: Partial<Omit<OverviewCardFilter, 'bucket'>> = {},
  archivedCards: ReadonlyArray<OverviewCard> = [],
): { all: number; needs_attention: number; running: number; unread_done: number; archived: number } {
  const { source, profileId = '', nodeId = '', ...filters } = ctx
  const base = { ...filters, bucket: 'all' as const, profileId, nodeId }
  const scoped = filterOverviewCards(cards, { ...base, source })
  return countMatchingBuckets(scoped, archivedCards.length ? filterOverviewCards(archivedCards, base).length : 0)
}

export function countMatchingBuckets(scoped: readonly OverviewCard[], archived: number) {
  const counts = { all: scoped.length, needs_attention: 0, running: 0, unread_done: 0, archived }
  for (const { bucket } of scoped) if (bucket !== 'quiet' && bucket !== 'archived') counts[bucket]++
  return counts
}

type OverviewOptionCard = Pick<OverviewCard, 'root' | 'profileLabel'>

// The shared formatter only needs one other key with the same leaf name.
// Passing every project to every call made distinct workspaces quadratic.
function projectLabels(keys: Iterable<string>): Map<string, string> {
  const labels = new Map<string, string>()
  const firstByLeaf = new Map<string, string>()
  for (const key of keys) {
    if (!key || labels.has(key)) continue
    const leaf = overviewProjectLabel(key)
    const first = firstByLeaf.get(leaf)
    if (first === undefined) {
      firstByLeaf.set(leaf, key)
      labels.set(key, leaf)
    } else {
      const pair = [first, key]
      labels.set(first, overviewProjectLabel(first, pair))
      labels.set(key, overviewProjectLabel(key, pair))
    }
  }
  return labels
}

export function overviewProjectOptions(cards: ReadonlyArray<OverviewOptionCard>): Array<{ id: string; label: string }> {
  return Array.from(projectLabels(cards.map(c => overviewProjectKey(c.root))), ([id, label]) => ({ id, label }))
}

export function conversationProfileOptions(cards: readonly OverviewOptionCard[]) {
  const profiles = new Map<string, string>()
  for (const { root, profileLabel } of cards) profiles.set(root.profileId, profileLabel || root.profileId)
  const names = new Set<string>()
  const duplicates = new Set<string>()
  for (const label of profiles.values()) {
    if (names.has(label)) duplicates.add(label)
    names.add(label)
  }
  return Array.from(profiles, ([id, label]) => ({ id, label: duplicates.has(label) ? `${label} · @${id}` : label }))
}

/** 全部已知卡片（含归档）决定筛选选项。未指定的目录参与计数，但不会成为下拉项。 */
export function overviewFilterOptions(cards: readonly OverviewOptionCard[], automatedCount = 0, source: OverviewSourceFilter = 'human') {
  const profileOptions = conversationProfileOptions(cards)
  const nodes = new Set<string>()
  const projects = new Set<string>()
  for (const { root } of cards) {
    nodes.add(overviewNodeKey(root))
    projects.add(overviewProjectKey(root))
  }
  return {
    profileOptions,
    nodeOptions: [...nodes], projectLabelByKey: projectLabels(projects),
    available: { project: projects.size > 1, profile: profileOptions.length > 1, node: nodes.size > 1, source: automatedCount > 0 || source !== 'human' },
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
  independent?: boolean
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
  if (input.independent) {
    const value = t('shell.scope.unlinked')
    out.push({ kind: 'scope', param: 'scope', icon: 'layers', label: value, clearLabel: t('shell.overview.clearFilterChip', { name: t('shell.sidebar.conversations'), value }) })
  } else if (input.scope) {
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

type CardGroup<T> = Omit<OverviewCardGroup, 'cards'> & { cards: T[] }

interface GroupOptions {
  directory?: ConversationDirectory
  nowMs?: number
  tracking?: Pick<ReadonlyMap<number, ConversationTracking>, 'get'>
}

export function groupByStatus<T extends Pick<OverviewCard, 'root' | 'bucket'>>(
  cards: readonly T[], t: WebMessageTranslator, { tracking, separateResolved = true }: Pick<GroupOptions, 'tracking'> & { separateResolved?: boolean } = {},
) {
  const groups = new Map<StatusGroup, T[]>()
  for (const card of cards) {
    const state = card.bucket === 'quiet' && tracking?.get(card.root.id)
    const key = state === 'open' ? 'following' : state === 'resolved' && separateResolved ? 'resolved' : card.bucket
    const group = groups.get(key)
    if (group) group.push(card)
    else groups.set(key, [card])
  }
  return STATUS_GROUPS.flatMap(status => {
    const rows = groups.get(status)
    if (!rows) return []
    const trackingGroup: ConversationTracking | undefined = status === 'following' ? 'open' : status === 'resolved' ? 'resolved' : undefined
    return [{ key: `bucket:${status}`, kind: 'bucket' as const, trackingGroup, bucket: rows[0]!.bucket, label: t(BUCKET_LABEL_KEYS[status]), cards: rows }]
  })
}

export function groupOverviewCards<T extends Pick<OverviewCard, 'root' | 'bucket' | 'profileLabel'> & Partial<Pick<OverviewCard, 'representative'>>>(
  cards: ReadonlyArray<T>, groupBy: OverviewGroupBy, t: WebMessageTranslator, { directory, nowMs = Date.now(), tracking }: GroupOptions = {},
): CardGroup<T>[] {
  if (cards.length === 0) return []
  if (groupBy === 'status' || (isConversationGroupKey(groupBy) && directory?.key !== groupBy)) return groupByStatus(cards, t, { tracking })
  const byKey = new Map<string, CardGroup<T>>()
  const labels = groupBy === 'project' ? projectLabels(cards.map(c => overviewProjectKey(c.root))) : undefined
  for (const card of cards) {
    let id: string
    let init: () => CardGroup<T>
    if (groupBy === 'date') {
      const bucket = resolveDateBucket(Math.max(card.root.updatedAt, card.representative?.updatedAt ?? 0), nowMs)
      id = bucket
      init = () => ({ key: `date:${bucket}`, kind: 'date', label: t(DATE_BUCKET_LABEL_KEYS[bucket]), cards: [] })
    } else if (groupBy === 'profile') {
      id = card.root.profileId
      init = () => ({ key: `profile:${id}`, kind: 'profile', label: card.profileLabel || id, cards: [] })
    } else if (groupBy === 'project') {
      id = overviewProjectKey(card.root)
      init = () => ({ key: `project:${id || 'none'}`, kind: 'project', projectKey: id, label: id ? labels!.get(id)! : t('shell.overview.noProject'), cards: [] })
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
  return groupBy === 'date' ? DATE_BUCKET_ORDER.map(key => byKey.get(key)).filter(group => group !== undefined) : [...byKey.values()]
}

type SectionRow = Pick<OverviewCard, 'root' | 'profileLabel' | 'bucket' | 'childMatch'>
export interface ConversationListSection {
  key: string
  group?: Omit<OverviewCardGroup, 'cards'>
  items: readonly OverviewCard[]
  /** Includes archived matches on pages not fetched yet. */
  rows: readonly SectionRow[]
  collapsed?: boolean
}

export function conversationSections(cards: OverviewCard[], t: WebMessageTranslator, options: GroupOptions & {
  groupBy?: OverviewGroupBy; flat?: boolean; archive?: readonly SectionRow[]; automated?: OverviewCard[]
  sources?: ReadonlySet<number>; collapsed: ReadonlySet<string>
}) {
  const { archive, sources, automated, collapsed } = options
  const sections: ConversationListSection[] = []
  const append = (key: string, items: readonly OverviewCard[], rows: readonly SectionRow[], group?: ConversationListSection['group']) => {
    sections.push({ key, group, items, rows, collapsed: key !== 'flat' && collapsed.has(key) })
  }
  if (options.flat) {
    if (archive || cards.length) append('flat', cards, archive ?? cards)
  } else {
    if (sources?.size) {
      const items = cards.filter(c => sources.has(c.root.id))
      if (items.length) append('source', items, items, { key: 'source', kind: 'source', label: t('shell.related.sources') })
    }
    const groupBy = options.groupBy ?? 'status'
    if (archive) {
      const loaded = new Map(cards.map(c => [overviewRowId(c), c]))
      for (const group of groupOverviewCards(archive, groupBy, t, options)) {
        append(group.key, group.cards.flatMap(row => loaded.get(overviewRowId(row)) ?? []), group.cards, group)
      }
    } else {
      const rows = sources?.size ? cards.filter(c => !sources.has(c.root.id)) : cards
      for (const group of groupOverviewCards(rows, groupBy, t, options)) append(group.key, group.cards, group.cards, group)
    }
  }
  if (automated?.length) append('partition:automated', automated, automated)
  return sections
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
    const invalid = key === 'fixed' ? value !== '1'
      : key === 'group' ? !isOverviewGrouping(value)
      : (key === 'bucket' || key === 'source') && !VALID_PARAM_SETS[key].has(value)
    if (!known || invalid) {
      deletions[key] = undefined
      needed = true
    }
  }
  return needed ? deletions : null
}

const sidebarRecency = (a: OverviewCard, b: OverviewCard) =>
  b.root.updatedAt - a.root.updatedAt || b.root.createdAt - a.root.createdAt || b.root.id - a.root.id

export function buildSidebarGroupedWorkingSet(input: {
  retainedIds?: ReadonlySet<number>
  tracking?: ReadonlyMap<number, ConversationTracking>
  directories?: readonly ConversationDirectory[]
  cards: ReadonlyArray<OverviewCard>
  profileId?: string
  query?: string
  t: WebMessageTranslator
}): SidebarGroupedWorkingSet {
  const { cards, retainedIds, t } = input
  const search = overviewSearch(input)
  const searchActive = !!search.needle || !!input.profileId
  let totalRootCount = 0
  const groups: SidebarWorkingSetGroup[] = []
  const pinned: OverviewCard[] = []
  const unpinned: OverviewCard[] = []
  for (const card of cards) {
    if (card.automated) continue
    totalRootCount++
    const target = card.root.pinned ? pinned : unpinned
    if (searchActive) search.appendMatches(target, card)
    else target.push(card)
  }
  const single = searchActive && pinned.length + unpinned.length === 1 ? pinned[0] ?? unpinned[0] : undefined
  if (pinned.length) {
    pinned.sort((a, b) => CARD_BUCKET_ORDER[a.bucket] - CARD_BUCKET_ORDER[b.bucket] || sidebarRecency(a, b))
    groups.push({ key: 'pinned', kind: 'pinned', label: t('shell.sidebar.pinnedGroup'), cards: pinned })
  }
  for (const group of groupByStatus(unpinned, t, { tracking: input.tracking, separateResolved: false })) {
    if (group.bucket === 'quiet') group.cards.sort(sidebarRecency)
    const recent = group.key === 'bucket:quiet'
    if (recent) group.label = t('shell.sidebar.recent')
    if (!searchActive && recent && group.cards.length > 8) {
      // Keep open panes and inline edits reachable, even when they refer to a deep child.
      group.cards = group.cards.filter((card, index) =>
        index < 8 || (retainedIds?.size && card.tree.members.some(({ id }) => retainedIds.has(id))))
    }
    groups.push(group)
  }
  return { groups, totalRootCount, searchActive, ...(single && { singleMatchId: overviewRowId(single) }) }
}

export function resolveSidebarOverviewDescendants(input: {
  card: OverviewCard
  expanded: boolean
  activeConversationIds: ReadonlySet<number>
}): SidebarOverviewDescendantsSlice {
  const { card, expanded, activeConversationIds } = input
  const descendants = overviewDescendantRows(card).direct
  if (descendants.length === 0) return { visible: [], hiddenCount: 0, hasCollapsibleQuiet: false }

  const branchByConv = new Map<number, number>()
  for (const d of descendants) for (const id of d.subtreeConversationIds ?? [d.conv.id]) branchByConv.set(id, d.conv.id)
  const currentBranches = new Set<number>()
  for (const id of activeConversationIds) { const b = branchByConv.get(id); if (b !== undefined) currentBranches.add(b) }
  const isAttn = (d: OverviewDescendant) => (d.subtreeErrorCount ?? 0) > 0 || (d.subtreeWaitingCount ?? 0) > 0
  const ranked = [...descendants].sort(
    (a, b) =>
      Number(currentBranches.has(b.conv.id)) - Number(currentBranches.has(a.conv.id)) ||
      Number(isAttn(b)) - Number(isAttn(a)) ||
      a.conv.createdAt - b.conv.createdAt ||
      a.conv.id - b.conv.id,
  )
  const selected = expanded ? ranked : ranked.filter((d) => currentBranches.has(d.conv.id) || isAttn(d)).slice(0, SIDEBAR_DESCENDANT_AUTO_LIMIT)
  const selectedIds = new Set(selected.map((d) => d.conv.id))
  const visible = descendants.filter((d) => selectedIds.has(d.conv.id))
  return { visible, hiddenCount: Math.max(0, ranked.length - visible.length), hasCollapsibleQuiet: ranked.length > 0 }
}

export function resolveSidebarOverviewPrimaryTarget(card: OverviewCard, visibleDescendants: ReadonlyArray<OverviewDescendant>): number {
  if (card.directOpen || card.targetConversationId === card.root.id) return card.targetConversationId
  return visibleDescendants.some(d => d.conv.id === card.targetConversationId) ? card.root.id : card.targetConversationId
}
